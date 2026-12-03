import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { harness, type TestHarness } from "./helpers.ts";
import { buildApp } from "../src/http/appFactory.ts";
import { LoginTicketService } from "../src/service/loginTicketService.ts";
import { PHONES } from "./support/fixtures.ts";

let h: TestHarness;
let app: FastifyInstance;

/** 三年级2班：parentTwoKids（child1）与 parentOneKid（child1）。 */
const CLASS = "三年级2班";

let firstBatchId = "";
let firstRecipients: Array<{ personId: string; claimCode: string }> = [];

before(async () => {
  h = await harness();
  app = buildApp({
    config: h.config,
    directory: h.directory,
    logout: h.logout,
    loginTickets: new LoginTicketService({
      db: h.guarded,
      rawDb: h.raw,
      config: h.config,
      databaseRole: h.config.databaseRole,
    }),
    claimBatches: h.claimBatches,
    phoneChanges: h.phoneChanges,
    studentLogins: h.studentLogins,
    verifier: h.verifier,
    db: h.guarded,
  });
  await app.ready();

  // 种子数据自带 issued 认领码（供 claim 测试用），这里先作废，
  // 模拟"还没发过码"的初始状态；不影响其他测试文件（各自独立 PGlite）。
  await (await h.raw.raw()).query(
    `update claim_code set status = 'revoked' where tenant_id = $1`,
    [h.config.tenantId],
  );
});

after(async () => {
  await app.close();
  await (await h.raw.raw()).close();
});

function internal(extra: Record<string, string> = {}) {
  return { "x-sasu-internal-token": h.config.internalApiToken, ...extra };
}

test("按班级生成认领码：一人一码，CSV 含表头与全部收件人", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/internal/keycloak/claim-batches",
    headers: internal(),
    payload: { classScope: CLASS, actorPersonId: h.seed.ids.teacherPerson, format: "json" },
  });

  assert.equal(response.statusCode, 200);
  const body = response.json<{
    batchId: string;
    classScope: string;
    skippedExisting: number;
    recipients: Array<{ personId: string; claimCode: string; phoneMasked: string }>;
  }>();
  assert.equal(body.classScope, CLASS);
  assert.equal(body.skippedExisting, 0);
  assert.equal(body.recipients.length, 2, "三年级2班应有两个家长");
  assert.equal(new Set(body.recipients.map((r) => r.personId)).size, 2, "不能给同一人发两个码");
  for (const recipient of body.recipients) {
    assert.match(recipient.claimCode, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    assert.match(recipient.phoneMasked, /^\d{3}\*{4}\d{4}$/);
  }

  firstBatchId = body.batchId;
  firstRecipients = body.recipients;
});

test("CSV 导出带 BOM 与表头，明文码只在这一份响应里", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/internal/keycloak/claim-batches",
    headers: internal(),
    payload: { classScope: "五年级1班", actorPersonId: h.seed.ids.teacherPerson },
  });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"] as string, /text\/csv/);
  assert.match(response.headers["content-disposition"] as string, /attachment/);
  assert.ok(response.headers["x-sasu-batch-id"]);

  const csv = response.body;
  assert.ok(csv.startsWith("\uFEFF"), "Excel 打开中文需要 BOM");
  const lines = csv.replace(/^\uFEFF/, "").trimEnd().split("\r\n");
  assert.equal(lines[0], "班级,学生姓名,家长关系,家长手机号,认领码,有效期至");
  // 五年级1班：parentTwoKids（child2/child3）+ teacherParent（child3）。
  // 但 parentTwoKids 在上一个用例已拿到三年级2班的码，本次被跳过 → 只剩 teacherParent。
  assert.equal(lines.length, 2);
});

test("明文码不落库：库里只有 argon2 哈希", async () => {
  const raw = await h.raw.raw();
  const rows = await raw.query<{ code_hash: string }>(
    `select code_hash from claim_code where batch_id = $1`,
    [firstBatchId],
  );
  assert.equal(rows.rows.length, 2);
  for (const row of rows.rows) {
    assert.match(row.code_hash, /^\$argon2/, "只能存 argon2id 哈希");
  }
  for (const recipient of firstRecipients) {
    assert.ok(
      !rows.rows.some((row) => row.code_hash.includes(recipient.claimCode)),
      "明文码不得出现在任何 code_hash 中",
    );
  }
});

test("生成的码可用于首次登录，且只能用一次", async () => {
  const recipient = firstRecipients.find(
    (row) => row.personId === h.seed.ids.oneKidPerson,
  );
  assert.ok(recipient, "oneKidPerson 应在三年级2班的收件人里");

  const first = await h.directory.claim({
    phone: PHONES.parentOneKid,
    claimCode: recipient.claimCode,
    password: "NewPassw0rd",
    meta: h.meta,
  });
  assert.equal(first.personId, h.seed.ids.oneKidPerson);

  await assert.rejects(
    h.directory.claim({
      phone: PHONES.parentOneKid,
      claimCode: recipient.claimCode,
      password: "NewPassw0rd",
      meta: h.meta,
    }),
    /CLAIM_REJECTED/,
  );
});

test("重复生成同班级：已持码的人被跳过，并如实报告跳过人数", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/internal/keycloak/claim-batches",
    headers: internal(),
    payload: { classScope: CLASS, actorPersonId: h.seed.ids.teacherPerson, format: "json" },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json<{
    skippedExisting: number;
    recipients: Array<{ personId: string }>;
  }>();
  // parentTwoKids 仍持有未过期码 → 跳过；oneKidPerson 的码已用掉 → 可再发
  assert.equal(body.skippedExisting, 1);
  assert.equal(body.recipients.length, 1);
  assert.equal(body.recipients[0]!.personId, h.seed.ids.oneKidPerson);
});

test("整批作废后，未使用的码立即失效", async () => {
  const revoked = await app.inject({
    method: "POST",
    url: `/internal/keycloak/claim-batches/${firstBatchId}/revoke`,
    headers: internal(),
    payload: { actorPersonId: h.seed.ids.teacherPerson },
  });
  assert.equal(revoked.statusCode, 200);
  // 该批次两个码：一个已 used，一个仍 issued
  assert.equal(revoked.json().revoked, 1);

  const summary = await app.inject({
    method: "GET",
    url: `/internal/keycloak/claim-batches/${firstBatchId}`,
    headers: internal(),
  });
  assert.equal(summary.statusCode, 200);
  assert.equal(summary.json().used, 1);
  assert.equal(summary.json().revoked, 1);
  assert.equal(summary.json().issued, 0);
  assert.ok(summary.json().revokedAt);

  const again = await app.inject({
    method: "POST",
    url: `/internal/keycloak/claim-batches/${firstBatchId}/revoke`,
    headers: internal(),
    payload: { actorPersonId: h.seed.ids.teacherPerson },
  });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().code, "BATCH_ALREADY_REVOKED");
});

test("作废的码不能再用于首次登录", async () => {
  const recipient = firstRecipients.find(
    (row) => row.personId === h.seed.ids.parentPerson,
  );
  assert.ok(recipient);
  await assert.rejects(
    h.directory.claim({
      phone: PHONES.parentTwoKids,
      claimCode: recipient.claimCode,
      password: "NewPassw0rd",
      meta: h.meta,
    }),
    /CLAIM_REJECTED/,
  );
});

test("没有服务凭证不能批量发码", async () => {
  const denied = await app.inject({
    method: "POST",
    url: "/internal/keycloak/claim-batches",
    payload: { classScope: CLASS, actorPersonId: h.seed.ids.teacherPerson },
  });
  assert.equal(denied.statusCode, 401);
});

test("不存在的班级不产生空批次", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/internal/keycloak/claim-batches",
    headers: internal(),
    payload: { classScope: "不存在的班级", actorPersonId: h.seed.ids.teacherPerson },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().code, "NO_RECIPIENTS");
});

test("生成与作废都写审计，且审计里没有明文码", async () => {
  const raw = await h.raw.raw();
  const rows = await raw.query<{ action: string; detail: Record<string, unknown> }>(
    `select action, detail from audit_log
      where action like 'claim_code.batch_%' order by occurred_at`,
  );
  const actions = rows.rows.map((row) => row.action);
  assert.ok(actions.includes("claim_code.batch_created"));
  assert.ok(actions.includes("claim_code.batch_revoked"));

  const serialized = JSON.stringify(rows.rows);
  for (const recipient of firstRecipients) {
    assert.ok(!serialized.includes(recipient.claimCode), "审计不得记录明文码");
  }
});
