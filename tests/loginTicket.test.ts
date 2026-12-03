import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { harness, type TestHarness } from "./helpers.ts";
import { buildApp } from "../src/http/appFactory.ts";
import { LoginTicketService } from "../src/service/loginTicketService.ts";
import { createHash } from "node:crypto";

let h: TestHarness;
let app: ReturnType<typeof buildApp>;
let loginTickets: LoginTicketService;

before(async () => {
  h = await harness({
    keycloakLoginUrl: "https://sso.test.invalid/realms/sasu/protocol/openid-connect/auth?sasu_ticket={sasu_ticket}",
  });
  loginTickets = new LoginTicketService({
    db: h.guarded,
    rawDb: h.raw,
    config: h.config,
    databaseRole: h.config.databaseRole,
  });
  app = buildApp({
    config: h.config,
    directory: h.directory,
    logout: h.logout,
    loginTickets,
    claimBatches: h.claimBatches,
    phoneChanges: h.phoneChanges,
    studentLogins: h.studentLogins,
    verifier: h.verifier,
    db: h.guarded,
  });
  await app.ready();
});

after(async () => {
  await app.close();
  await (await h.raw.raw()).close();
});

async function issueTeacherTicket(): Promise<string> {
  const result = await loginTickets.issue({
    sourceSystem: "dingtalk",
    personId: h.seed.ids.teacherPerson,
    meta: h.meta,
  });
  return result.ticket;
}

function redeem(ticket: string, token = "test-internal-token-0123456789abcdef") {
  return app.inject({
    method: "POST",
    url: "/internal/keycloak/login-tickets/redeem",
    headers: { "x-sasu-internal-token": token },
    payload: { ticket },
  });
}

test("登录票证 issue 后一次性 redeem 成功", async () => {
  const ticket = await issueTeacherTicket();
  const response = await redeem(ticket);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(JSON.stringify(response.headers).includes(ticket), false);
  assert.deepEqual(response.json(), {
    personId: h.seed.ids.teacherPerson,
    tenantId: h.config.tenantId,
    authEpoch: 1,
  });
});

test("登录票证二次 redeem 返回 410，不泄露账号存在性", async () => {
  const ticket = await issueTeacherTicket();
  await redeem(ticket);
  const replay = await redeem(ticket);
  assert.equal(replay.statusCode, 410);
  assert.equal(replay.json().code, "LOGIN_TICKET_INVALID");
  assert.equal(JSON.stringify(replay.headers).includes(ticket), false);

  const unknown = await redeem("unknown-ticket-value-0123456789abcdef");
  assert.equal(unknown.statusCode, 410);
  assert.deepEqual(unknown.json(), replay.json());
});

test("登录票证 replay/expired 不把身份列带出兑换函数", async () => {
  const raw = await h.raw.raw();

  const replayed = await issueTeacherTicket();
  await redeem(replayed);
  const replayRows = await raw.query<{
    status: string;
    source_system: string | null;
    person_id: string | null;
    tenant_id: string | null;
  }>(
    `select status, source_system, person_id, tenant_id
       from redeem_login_ticket($1, $2, $3)`,
    [createHash("sha256").update(replayed).digest("hex"), h.meta.sourceIp, h.meta.userAgent],
  );
  assert.equal(replayRows.rows[0]?.status, "replay");
  assert.equal(replayRows.rows[0]?.source_system, null);
  assert.equal(replayRows.rows[0]?.person_id, null);
  assert.equal(replayRows.rows[0]?.tenant_id, null);

  const expired = await issueTeacherTicket();
  await raw.query(
    `update login_ticket
        set created_at = now() - interval '61 seconds',
            expires_at = now() - interval '1 second'
      where ticket_hash = $1`,
    [createHash("sha256").update(expired).digest("hex")],
  );
  const expiredRows = await raw.query<{
    status: string;
    source_system: string | null;
    person_id: string | null;
    tenant_id: string | null;
  }>(
    `select status, source_system, person_id, tenant_id
       from redeem_login_ticket($1, $2, $3)`,
    [createHash("sha256").update(expired).digest("hex"), h.meta.sourceIp, h.meta.userAgent],
  );
  assert.equal(expiredRows.rows[0]?.status, "expired");
  assert.equal(expiredRows.rows[0]?.source_system, null);
  assert.equal(expiredRows.rows[0]?.person_id, null);
  assert.equal(expiredRows.rows[0]?.tenant_id, null);
});

test("登录票证过期拒绝", async () => {
  const ticket = await issueTeacherTicket();
  const raw = await h.raw.raw();
  await raw.query(
    `update login_ticket
        set created_at = now() - interval '61 seconds',
            expires_at = now() - interval '1 second'
      where ticket_hash = $1`,
    [createHash("sha256").update(ticket).digest("hex")],
  );
  const expired = await redeem(ticket);
  assert.equal(expired.statusCode, 410);
  assert.equal(expired.json().code, "LOGIN_TICKET_INVALID");
});

test("数据库拒绝超过 60 秒的登录票证", async () => {
  const raw = await h.raw.raw();
  await assert.rejects(
    raw.query(
      `insert into login_ticket
         (source_system, ticket_hash, person_id, tenant_id, expires_at, created_at)
       values ('dingtalk', $1, $2, $3, now() + interval '61 seconds', now())`,
      ["f".repeat(64), h.seed.ids.teacherPerson, h.config.tenantId],
    ),
    /login_ticket_expiry_within_60s/,
  );
});

test("登录票证并发兑换只有一个成功", async () => {
  const ticket = await issueTeacherTicket();
  const responses = await Promise.all([redeem(ticket), redeem(ticket)]);
  assert.equal(
    responses.filter((response) => response.statusCode === 200).length,
    1,
  );
  assert.equal(
    responses.filter((response) => response.statusCode === 410).length,
    1,
  );
});

test("登录票证明文不落库，票证服务凭证必填", async () => {
  const ticket = await issueTeacherTicket();
  const raw = await h.raw.raw();
  const rows = await raw.query<{ ticket_hash: string }>(
    `select ticket_hash from login_ticket where source_system = 'dingtalk'`,
  );
  const expected = createHash("sha256").update(ticket).digest("hex");
  assert.ok(rows.rows.some((row) => row.ticket_hash === expected));
  assert.equal(JSON.stringify(rows.rows).includes(ticket), false);

  const unauthenticated = await redeem(ticket, "wrong-token-0123456789abcdef");
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(JSON.stringify(unauthenticated.body).includes(h.seed.ids.teacherPerson), false);
});

test("登录票证签发/兑换/重放均审计，detail 不含明文", async () => {
  const ticket = await issueTeacherTicket();
  await redeem(ticket);
  await redeem(ticket);

  const raw = await h.raw.raw();
  const audits = await raw.query<{
    action: string;
    result: string;
    source_ip: string;
    user_agent: string;
    detail: Record<string, unknown>;
  }>(
    `select action, result, source_ip::text, user_agent, detail
       from audit_log
      where action like 'login_ticket.%'
      order by occurred_at`,
  );
  const rows = audits.rows;
  assert.ok(rows.some((row) => row.action === "login_ticket.issue" && row.result === "allow"));
  assert.ok(rows.some((row) => row.action === "login_ticket.redeem" && row.result === "allow"));
  assert.ok(rows.some((row) => row.action === "login_ticket.replay" && row.result === "deny"));
  const issued = rows.find((row) => row.action === "login_ticket.issue");
  assert.equal(issued?.source_ip, `${h.meta.sourceIp}/32`);
  assert.equal(issued?.user_agent, h.meta.userAgent);
  for (const row of rows) {
    assert.ok(row.source_ip);
    assert.ok(row.user_agent);
    assert.equal(JSON.stringify(row.detail).includes(ticket), false);
  }
});
