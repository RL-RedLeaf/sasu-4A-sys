import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { harness, type TestHarness } from "./helpers.ts";
import { buildApp } from "../src/http/appFactory.ts";
import { DingtalkAppTokenClient } from "../src/broker/connectors/dingtalk/tokenClient.ts";
import { DingtalkIdentityResolver } from "../src/broker/connectors/dingtalk/identityResolver.ts";
import { DingtalkFreeLoginService } from "../src/broker/connectors/dingtalk/freeLoginService.ts";
import { DingtalkStreamEventService } from "../src/broker/connectors/dingtalk/streamEventService.ts";
import { LoginTicketService } from "../src/service/loginTicketService.ts";
import { DingtalkScanService } from "../src/broker/connectors/dingtalk/scanService.ts";
import { MemoryAuthStateStore } from "../src/broker/connectors/dingtalk/memoryAuthStateStore.ts";
import { PgAuthStateStore } from "../src/broker/connectors/pgAuthStateStore.ts";
import { createDingtalkRouteRegistrar } from "../src/broker/connectors/dingtalk/routes.ts";
import { HttpJsonFetch } from "../src/broker/connectors/httpJsonFetch.ts";
import { ExternalIdentityDirectory } from "../src/service/externalIdentityDirectory.ts";
import { loadConfig } from "../src/config.ts";
import { createHash } from "node:crypto";
import { seedDingtalkExternalIdentities } from "./support/fixtures.ts";

let h: TestHarness;
let app: FastifyInstance;

before(async () => {
  h = await harness({
    dingtalkEnabled: true,
    dingtalkClientId: "ding-client-id",
    dingtalkClientSecret: "ding-client-secret",
    dingtalkCorpId: "corp-a",
    dingtalkRedirectUrl: "https://broker.test.invalid/callback/dingtalk/scan",
    keycloakLoginUrl:
      "https://sso.test.invalid/realms/sasu/protocol/openid-connect/auth?sasu_ticket={sasu_ticket}",
  });
  const appScope = createHash("sha256").update(h.config.dingtalkClientId).digest("hex");
  await seedDingtalkExternalIdentities(await h.raw.raw(), h.seed.ids, appScope);
  const externalDirectory = new ExternalIdentityDirectory({ db: h.guarded, config: h.config });
  const appToken = new DingtalkAppTokenClient({
    clientId: h.config.dingtalkClientId,
    clientSecret: h.config.dingtalkClientSecret,
    apiBaseUrl: "https://api.dingtalk.com",
    fetch: {
      async json<T>(): Promise<T> {
        return { accessToken: "app-token", expireIn: 7200 } as T;
      },
    },
  });
  const resolver = new DingtalkIdentityResolver({
    directory: externalDirectory,
    config: {
      clientId: h.config.dingtalkClientId,
      corpId: h.config.dingtalkCorpId,
      appToken,
      fetch: {
        async json<T>(url: string): Promise<T> {
          assert.match(url, /^https:\/\/oapi\.dingtalk\.com\/topapi\/user\/getbyunionid\?unionId=/);
          const unionId = new URL(url).searchParams.get("unionId");
          if (unionId === "union-unknown") {
            throw new Error("source user not in visible range");
          }
          return { result: { userid: "user-teacher" } } as T;
        },
      },
    },
  });
  const dingtalkScan = new DingtalkScanService({
    config: {
      clientId: h.config.dingtalkClientId,
      clientSecret: h.config.dingtalkClientSecret,
      corpId: h.config.dingtalkCorpId,
      redirectUrl: h.config.dingtalkRedirectUrl,
      stateTtlSeconds: 300,
    },
    fetch: mockDingtalkFetch(),
    stateStore: new PgAuthStateStore({
      db: h.raw,
      sourceSystem: "dingtalk",
      appRole: h.config.databaseRole,
    }),
    resolver,
  });
  const dingtalkFreeLogin = new DingtalkFreeLoginService({
    config: {
      corpId: h.config.dingtalkCorpId,
      appToken,
      fetch: {
        async json<T>(url: string): Promise<T> {
          const code = new URL(url).searchParams.get("code");
          if (code === "free-login-code") {
            return { result: { userid: "user-teacher", unionid: "union-teacher" } } as T;
          }
          return { result: { userid: "user-missing", unionid: "union-missing" } } as T;
        },
      },
    },
    resolver,
  });
  const dingtalkStreamEvents = new DingtalkStreamEventService({
    db: h.guarded,
    config: h.config,
  });
  const loginTickets = new LoginTicketService({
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
    connectors: [
      createDingtalkRouteRegistrar({
        scan: dingtalkScan,
        freeLogin: dingtalkFreeLogin,
        stream: dingtalkStreamEvents,
        keycloakLoginUrl: h.config.keycloakLoginUrl,
        loginTickets,
        eventInternalToken: h.config.internalApiToken,
      }),
    ],
  });
  await app.ready();
});

after(async () => {
  await app.close();
  await (await h.raw.raw()).close();
});

function mockDingtalkFetch() {
  return {
    async json<T>(url: string, init?: RequestInit & { json?: unknown }): Promise<T> {
      if (url === "https://api.dingtalk.com/v1.0/oauth2/userAccessToken") {
        assert.equal((init?.json as { grantType: string }).grantType, "authorization_code");
        const unionId =
          (init?.json as { code: string }).code === "code-unknown"
            ? "union-unknown"
            : "union-teacher";
        return { corpId: "corp-a", unionId, accessToken: "source-token" } as T;
      }
      throw new Error(`unexpected mock URL: ${url}`);
    },
  };
}

test("钉钉扫码返回授权地址，state 一次性且 authCode 不能重放", async () => {
  const scan = await app.inject({ method: "GET", url: "/auth/dingtalk/scan" });
  assert.equal(scan.statusCode, 200);
  const authorizationUrl = new URL(scan.json<{ authorizationUrl: string }>().authorizationUrl);
  const state = authorizationUrl.searchParams.get("state");
  assert.ok(state);

  const callbackUrl = `/callback/dingtalk/scan?authCode=code-once&state=${encodeURIComponent(state)}`;
  const ok = await app.inject({ method: "GET", url: callbackUrl });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().personId, h.seed.ids.teacherPerson);
  assert.equal(ok.json().next, "keycloak-authentication");
  assert.match(ok.json().loginTicket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(ok.headers["cache-control"], "no-store");
  assert.equal(JSON.stringify(ok.headers).includes(ok.json().loginTicket), false);
  assert.equal(
    new URL(ok.json().redirectTo).searchParams.get("sasu_ticket"),
    ok.json().loginTicket,
  );

  const replayCode = await app.inject({ method: "GET", url: callbackUrl });
  assert.equal(replayCode.statusCode, 401);
  assert.equal(replayCode.json().code, "INVALID_OAUTH_STATE");

  const scanAgain = await app.inject({ method: "GET", url: "/auth/dingtalk/scan" });
  const secondState = new URL(
    scanAgain.json<{ authorizationUrl: string }>().authorizationUrl,
  ).searchParams.get("state");
  const replayCodeWithNewState = await app.inject({
    method: "GET",
    url: `/callback/dingtalk/scan?authCode=code-once&state=${encodeURIComponent(secondState ?? "")}`,
  });
  assert.equal(replayCodeWithNewState.statusCode, 401);
  assert.equal(replayCodeWithNewState.json().code, "AUTH_CODE_REPLAY");
});

test("未知钉钉用户拒绝，不自动建号，也不泄露账号是否存在", async () => {
  const scan = await app.inject({ method: "GET", url: "/auth/dingtalk/scan" });
  const state = new URL(scan.json<{ authorizationUrl: string }>().authorizationUrl).searchParams.get("state");
  const response = await app.inject({
    method: "GET",
    url: `/callback/dingtalk/scan?authCode=code-unknown&state=${encodeURIComponent(state ?? "")}`,
  });
  assert.equal(response.statusCode, 401);
  assert.equal(response.json().code, "DINGTALK_IDENTITY_NOT_BOUND");
  assert.equal(response.json().message, "登录状态无效，请重新登录");

  const raw = await h.raw.raw();
  const people = await raw.query<{ count: string }>(
    "select count(*)::text as count from person",
  );
  assert.equal((people.rows[0] as { count: string } | undefined)?.count, "8");
});

test("钉钉来源标识只按 external_identity 四位组解析，并写登录来源审计", async () => {
  const raw = await h.raw.raw();
  const existing = await raw.query<{ external_identity_id: string }>(
    `select external_identity_id from external_identity where source_system = 'dingtalk' limit 1`,
  );
  assert.equal(existing.rows.length, 1);

  const audits = await raw.query<{
    action: string;
    result: string;
    reason_code: string | null;
    detail: Record<string, unknown>;
  }>(
    `select action, result, reason_code, detail
       from audit_log
      where action = 'identity.resolve'
      order by occurred_at desc`,
  );
  const rows = audits.rows as Array<{
    action: string;
    result: string;
    reason_code: string | null;
    detail: Record<string, unknown>;
  }>;
  assert.ok(rows.length >= 2);
  assert.equal(rows[0]?.reason_code, "IDENTITY_NOT_BOUND");
  assert.equal(rows[0]?.detail.sourceSystem, "dingtalk");
  assert.equal(rows[0]?.detail.idType, "union_id");
  assert.ok(!JSON.stringify(rows[0]?.detail).includes("corp"));
});

test("应用 token 按 clientId 缓存，到期前 5 分钟刷新，不逐请求换 token", async () => {
  let now = 0;
  let calls = 0;
  const fetcher = {
    async json<T>(url: string): Promise<T> {
      assert.equal(url, "https://api.dingtalk.com/v1.0/oauth2/accessToken");
      calls += 1;
      return { accessToken: `token-${calls}`, expireIn: 7200 } as T;
    },
  };
  const client = new DingtalkAppTokenClient({
    clientId: "client-a",
    clientSecret: "secret-a",
    apiBaseUrl: "https://api.dingtalk.com",
    fetch: fetcher,
    now: () => now,
  });
  assert.equal(await client.getAccessToken(), "token-1");
  assert.equal(await client.getAccessToken(), "token-1");
  now = (7200 - 299) * 1000;
  assert.equal(await client.getAccessToken(), "token-2");
  assert.equal(calls, 2);
});

test("配置未启用或缺少钉钉凭据时 fail closed", () => {
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: "test",
        PHONE_HASH_PEPPER: "test-pepper-0123456789abcdef",
        DINGTALK_ENABLED: "true",
        DINGTALK_CLIENT_ID: "",
      }),
    /DINGTALK_CLIENT_ID/,
  );
});

test("工作台端内免登解析 corpId+userId，不自动建号，也不签发 token", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/auth/dingtalk/freeLogin",
    payload: { authCode: "free-login-code" },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json<{
    personId: string;
    loginTicket: string;
    next: string;
  }>();
  assert.equal(body.personId, h.seed.ids.teacherPerson);
  assert.equal(body.next, "keycloak-authentication");
  assert.match(body.loginTicket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(JSON.stringify(response.headers).includes(body.loginTicket), false);
  assert.ok(!JSON.stringify(body).includes("token"));

  const missing = await app.inject({
    method: "POST",
    url: "/auth/dingtalk/freeLogin",
    payload: { authCode: "missing-user-code" },
  });
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.json().code, "DINGTALK_IDENTITY_NOT_BOUND");
});

test("钉钉回调签发的 ticket 可经内部接口兑换，重放返回 410", async () => {
  const scan = await app.inject({ method: "GET", url: "/auth/dingtalk/scan" });
  const state = new URL(
    scan.json<{ authorizationUrl: string }>().authorizationUrl,
  ).searchParams.get("state");
  const callback = await app.inject({
    method: "GET",
    url: `/callback/dingtalk/scan?authCode=code-ticket-flow&state=${encodeURIComponent(state ?? "")}`,
  });
  assert.equal(callback.statusCode, 200);
  const loginTicket = callback.json<{ loginTicket: string }>().loginTicket;

  const redeem = await app.inject({
    method: "POST",
    url: "/internal/keycloak/login-tickets/redeem",
    headers: { "x-sasu-internal-token": h.config.internalApiToken },
    payload: { ticket: loginTicket },
  });
  assert.equal(redeem.statusCode, 200);
  assert.equal(redeem.headers["cache-control"], "no-store");
  assert.equal(JSON.stringify(redeem.headers).includes(loginTicket), false);
  assert.equal(redeem.json().personId, h.seed.ids.teacherPerson);
  assert.equal(redeem.json().tenantId, h.config.tenantId);

  const replay = await app.inject({
    method: "POST",
    url: "/internal/keycloak/login-tickets/redeem",
    headers: { "x-sasu-internal-token": h.config.internalApiToken },
    payload: { ticket: loginTicket },
  });
  assert.equal(replay.statusCode, 410);
  assert.equal(replay.json().code, "LOGIN_TICKET_INVALID");
});

test("钉钉 Stream 事件按 EventId 幂等，离职只禁用不删除", async () => {
  const body = {
    eventId: "event-001",
    corpId: "corp-a",
    eventType: "user_leave_org",
    userId: "user-teacher",
    version: 1,
  };
  const first = await app.inject({
    method: "POST",
    url: "/callback/dingtalk/stream",
    headers: { "x-sasu-internal-token": h.config.internalApiToken },
    payload: body,
  });
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().status, "applied");

  const second = await app.inject({
    method: "POST",
    url: "/callback/dingtalk/stream",
    headers: { "x-sasu-internal-token": h.config.internalApiToken },
    payload: body,
  });
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().status, "duplicate");

  const raw = await h.raw.raw();
  const person = await raw.query<{ status: string }>(
    `select p.status from person p
       join external_identity ei on ei.person_id = p.person_id
      where ei.external_id_norm = 'user-teacher'`,
  );
  const personRow = person.rows[0] as { status: string } | undefined;
  assert.equal(personRow?.status, "disabled");
});

test("钉钉 Stream 回调必须带服务凭证：伪造离职事件不得落库、不得禁用账号", async () => {
  const forged = {
    eventId: "event-forged",
    corpId: "corp-a",
    eventType: "user_leave_org",
    userId: "user-teacher",
    version: 1,
  };

  const denied = await app.inject({
    method: "POST",
    url: "/callback/dingtalk/stream",
    payload: forged,
  });
  assert.equal(denied.statusCode, 401);
  assert.equal(denied.json().code, "DINGTALK_EVENT_UNAUTHENTICATED");

  const wrongToken = await app.inject({
    method: "POST",
    url: "/callback/dingtalk/stream",
    headers: { "x-sasu-internal-token": "not-the-internal-token-0123456789" },
    payload: forged,
  });
  assert.equal(wrongToken.statusCode, 401);

  const raw = await h.raw.raw();
  const events = await raw.query("select 1 from dingtalk_event where event_id = 'event-forged'");
  assert.equal(events.rows.length, 0, "未认证事件不得写入去重表");

  const accepted = await app.inject({
    method: "POST",
    url: "/callback/dingtalk/stream",
    headers: { "x-sasu-internal-token": h.config.internalApiToken },
    payload: { ...forged, eventId: "event-authenticated" },
  });
  assert.equal(accepted.statusCode, 200);
});
