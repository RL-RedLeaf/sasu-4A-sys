import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { harness, type TestHarness } from "./helpers.ts";
import { buildApp } from "../src/http/appFactory.ts";
import { LoginTicketService } from "../src/service/loginTicketService.ts";
import { PHONES } from "./support/fixtures.ts";

let h: TestHarness;
let app: FastifyInstance;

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
});

after(async () => {
  await app.close();
  await (await h.raw.raw()).close();
});

async function staffToken() {
  return h.issueToken({
    sub: h.seed.ids.teacherPerson,
    personaId: h.seed.ids.teacherStaffPersona,
    activePersona: "staff",
    currentStudentId: null,
  });
}

async function guardianToken(studentId = h.seed.ids.child1) {
  return h.issueToken({
    sub: h.seed.ids.parentPerson,
    personaId: h.seed.ids.parentGuardianPersona,
    activePersona: "guardian",
    currentStudentId: studentId,
  });
}

test("公开入口不再提供 broker 自签 token 的登录接口", async () => {
  const login = await app.inject({
    method: "POST",
    url: "/auth/login",
    payload: { phone: PHONES.teacherParent, password: "Passw0rd!" },
  });
  assert.equal(login.statusCode, 404);

  const claim = await app.inject({
    method: "POST",
    url: "/auth/claim",
    payload: { phone: PHONES.parentOneKid, claimCode: "WXYZ-6789", password: "NewPassw0rd" },
  });
  assert.equal(claim.statusCode, 404);
});

test("鉴权只认 Keycloak bearer token，不把 token 放 URL", async () => {
  const response = await app.inject({ method: "GET", url: "/me" });
  assert.equal(response.statusCode, 401);
  assert.equal(response.json().code, "UNAUTHENTICATED");

  const token = await staffToken();
  const viaQuery = await app.inject({ method: "GET", url: `/me?token=${token}` });
  assert.equal(viaQuery.statusCode, 401, "token 出现在 URL 里不能被接受");
});

test("Keycloak token 的 claims 直接作为当前会话身份，不拼超级身份", async () => {
  const token = await guardianToken();
  const response = await app.inject({
    method: "GET",
    url: "/me",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().activePersona, "guardian");
  assert.equal(response.json().currentStudentId, h.seed.ids.child1);
  assert.equal(response.json().personId, h.seed.ids.parentPerson);
});

test("家长越权请求他人孩子成绩：403，而不是空数据或 302", async () => {
  const token = await guardianToken(h.seed.ids.child1);
  const ok = await app.inject({
    method: "GET",
    url: `/demo/students/${h.seed.ids.child1}/scores`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(ok.statusCode, 200);

  const denied = await app.inject({
    method: "GET",
    url: `/demo/students/${h.seed.ids.outsiderChild}/scores`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().code, "FORBIDDEN_RESOURCE");
});

test("教师 token 不能直接当家长用：只能按当前 persona 判定", async () => {
  const token = await staffToken();
  const children = await app.inject({
    method: "GET",
    url: "/me/children",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(children.statusCode, 403);
  assert.equal(children.json().code, "NOT_GUARDIAN_PERSONA");
});

test("家长孩子列表只含自己的孩子", async () => {
  const token = await guardianToken(h.seed.ids.child1);
  const response = await app.inject({
    method: "GET",
    url: "/me/children",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json<{ children: Array<{ studentId: string }> }>();
  assert.equal(body.children.length, 3);
  assert.ok(!body.children.some((child) => child.studentId === h.seed.ids.outsiderChild));
});

test("登出会调用 Keycloak 会话终止，而不是本地撤销 jti", async () => {
  const token = await guardianToken();
  const logout = await app.inject({
    method: "POST",
    url: "/auth/logout",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(logout.statusCode, 200);
  assert.equal(logout.json().revokedTokens, 0);
  assert.equal(h.keycloakAdmin.calls.at(-1)?.action, "terminateSession");
});

test("内部 SPI 接口必须带服务凭证，浏览器 bearer token 不够", async () => {
  const denied = await app.inject({
    method: "POST",
    url: "/internal/keycloak/users/lookup",
    payload: { login: PHONES.teacherParent },
  });
  assert.equal(denied.statusCode, 401);

  const ok = await app.inject({
    method: "POST",
    url: "/internal/keycloak/users/lookup",
    headers: { "x-sasu-internal-token": h.config.internalApiToken },
    payload: { login: PHONES.teacherParent },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().user.personId, h.seed.ids.teacherPerson);
});

test("Keycloak credential validator 通过内部接口验证密码", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/internal/keycloak/credentials/verify",
    headers: { "x-sasu-internal-token": h.config.internalApiToken },
    payload: { personId: h.seed.ids.teacherPerson, password: "Passw0rd!" },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().valid, true);
});

test("错误响应不回显手机号，也不泄露账号是否存在", async () => {
  const known = await app.inject({
    method: "POST",
    url: "/internal/keycloak/credentials/verify",
    headers: { "x-sasu-internal-token": h.config.internalApiToken },
    payload: { personId: h.seed.ids.teacherPerson, password: "WrongPass1" },
  });
  const unknown = await app.inject({
    method: "POST",
    url: "/internal/keycloak/credentials/verify",
    headers: { "x-sasu-internal-token": h.config.internalApiToken },
    payload: { personId: crypto.randomUUID(), password: "WrongPass1" },
  });
  assert.equal(known.statusCode, 200);
  assert.equal(unknown.statusCode, 200);
  assert.equal(known.json().valid, false);
  assert.equal(unknown.json().valid, false);
  assert.ok(!JSON.stringify(known.json()).includes(PHONES.teacherParent));
});
