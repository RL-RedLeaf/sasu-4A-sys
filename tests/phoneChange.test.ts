import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { harness, type TestHarness } from "./helpers.ts";
import { buildApp } from "../src/http/appFactory.ts";
import { LoginTicketService } from "../src/service/loginTicketService.ts";
import { PHONES } from "./support/fixtures.ts";

let h: TestHarness;
let app: FastifyInstance;

const NEW_PHONE = "13900001111";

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

function internal() {
  return { "x-sasu-internal-token": h.config.internalApiToken };
}

async function guardianToken() {
  return h.issueToken({
    sub: h.seed.ids.oneKidPerson,
    personaId: h.seed.ids.oneKidGuardianPersona,
    activePersona: "guardian",
    currentStudentId: h.seed.ids.child1,
  });
}

async function parentToken() {
  return h.issueToken({
    sub: h.seed.ids.parentPerson,
    personaId: h.seed.ids.parentGuardianPersona,
    activePersona: "guardian",
    currentStudentId: h.seed.ids.child1,
  });
}

async function submitChange(phone = NEW_PHONE) {
  const token = await guardianToken();
  return app.inject({
    method: "POST",
    url: "/me/phone-change",
    headers: { authorization: `Bearer ${token}` },
    payload: { newPhone: phone },
  });
}

test("换号申请进入 pending，不立即改手机号", async () => {
  const response = await submitChange();
  assert.equal(response.statusCode, 200);
  const body = response.json<{ changeId: string; status: string; newPhoneMasked: string }>();
  assert.equal(body.status, "pending");
  assert.equal(body.newPhoneMasked, "139****1111");

  // 申请阶段旧号仍是唯一登录名
  assert.equal(
    (await h.directory.lookupByLogin({ phone: PHONES.parentOneKid }))?.personId,
    h.seed.ids.oneKidPerson,
  );
  assert.equal(await h.directory.lookupByLogin({ phone: NEW_PHONE }), null);
});

test("同一人不能同时有两个待审批申请", async () => {
  const response = await submitChange("13900002222");
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().code, "PHONE_CHANGE_PENDING");
});

test("新号与当前号相同直接拒绝", async () => {
  const response = await submitChange(PHONES.parentOneKid);
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().code, "PHONE_UNCHANGED");
});

test("新号已被他人占用时拒绝", async () => {
  // 用 parentTwoKids（当前无 pending）申请别人正在用的号，才能走到占用检查
  const token = await parentToken();
  const conflict = await app.inject({
    method: "POST",
    url: "/me/phone-change",
    headers: { authorization: `Bearer ${token}` },
    payload: { newPhone: PHONES.teacherParent },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, "PHONE_IN_USE");
});

test("审批通过后新号可登录、旧号立即失效", async () => {
  const raw = await h.raw.raw();
  const pending = await raw.query<{ change_id: string }>(
    `select change_id from phone_change
      where tenant_id = $1 and person_id = $2 and status = 'pending'`,
    [h.config.tenantId, h.seed.ids.oneKidPerson],
  );
  const changeId = pending.rows[0]?.change_id;
  assert.ok(changeId, "应存在一条待审批申请");

  const approved = await app.inject({
    method: "POST",
    url: `/internal/keycloak/phone-changes/${changeId}/approve`,
    headers: internal(),
    payload: { actorPersonId: h.seed.ids.teacherPerson },
  });
  assert.equal(approved.statusCode, 200);
  assert.equal(approved.json().phoneMasked, "139****1111");

  assert.equal(
    (await h.directory.lookupByLogin({ phone: NEW_PHONE }))?.personId,
    h.seed.ids.oneKidPerson,
  );
  assert.equal(
    await h.directory.lookupByLogin({ phone: PHONES.parentOneKid }),
    null,
    "旧号必须立即失效（二次放号风险）",
  );

  const history = await raw.query<{
    old_phone_masked: string;
    new_phone_masked: string;
    status: string;
  }>(`select old_phone_masked, new_phone_masked, status from phone_change where change_id = $1`, [
    changeId,
  ]);
  assert.equal(history.rows[0]?.status, "approved");
  assert.equal(history.rows[0]?.old_phone_masked, "138****0003");
  assert.equal(history.rows[0]?.new_phone_masked, "139****1111");
});

test("已处理的申请不能重复审批", async () => {
  const raw = await h.raw.raw();
  const decided = await raw.query<{ change_id: string }>(
    `select change_id from phone_change where status = 'approved' limit 1`,
  );
  const changeId = decided.rows[0]!.change_id;

  const again = await app.inject({
    method: "POST",
    url: `/internal/keycloak/phone-changes/${changeId}/approve`,
    headers: internal(),
    payload: { actorPersonId: h.seed.ids.teacherPerson },
  });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().code, "PHONE_CHANGE_ALREADY_DECIDED");
});

test("并发审批只有一个成功", async () => {
  const token = await h.issueToken({
    sub: h.seed.ids.parentPerson,
    personaId: h.seed.ids.parentGuardianPersona,
    activePersona: "guardian",
    currentStudentId: h.seed.ids.child1,
  });
  const submitted = await app.inject({
    method: "POST",
    url: "/me/phone-change",
    headers: { authorization: `Bearer ${token}` },
    payload: { newPhone: "13900003333" },
  });
  assert.equal(submitted.statusCode, 200);
  const changeId = submitted.json<{ changeId: string }>().changeId;

  const responses = await Promise.all([
    app.inject({
      method: "POST",
      url: `/internal/keycloak/phone-changes/${changeId}/approve`,
      headers: internal(),
      payload: { actorPersonId: h.seed.ids.teacherPerson },
    }),
    app.inject({
      method: "POST",
      url: `/internal/keycloak/phone-changes/${changeId}/approve`,
      headers: internal(),
      payload: { actorPersonId: h.seed.ids.teacherPerson },
    }),
  ]);
  assert.equal(responses.filter((r) => r.statusCode === 200).length, 1);
  assert.equal(responses.filter((r) => r.statusCode === 409).length, 1);
});

test("拒绝换号不改变手机号，并写 deny 审计", async () => {
  const token = await h.issueToken({
    sub: h.seed.ids.teacherPerson,
    personaId: h.seed.ids.teacherGuardianPersona,
    activePersona: "guardian",
    currentStudentId: h.seed.ids.child3,
  });
  const submitted = await app.inject({
    method: "POST",
    url: "/me/phone-change",
    headers: { authorization: `Bearer ${token}` },
    payload: { newPhone: "13900004444" },
  });
  assert.equal(submitted.statusCode, 200);
  const changeId = submitted.json<{ changeId: string }>().changeId;

  const rejected = await app.inject({
    method: "POST",
    url: `/internal/keycloak/phone-changes/${changeId}/reject`,
    headers: internal(),
    payload: { actorPersonId: h.seed.ids.teacherPerson, reason: "核验未通过" },
  });
  assert.equal(rejected.statusCode, 200);

  assert.equal(
    (await h.directory.lookupByLogin({ phone: PHONES.teacherParent }))?.personId,
    h.seed.ids.teacherPerson,
    "被拒绝后原号仍可用",
  );
  assert.equal(await h.directory.lookupByLogin({ phone: "13900004444" }), null);
});

test("用户只能给自己发起换号：personId 取自 token，忽略请求体", async () => {
  const token = await guardianToken();
  const response = await app.inject({
    method: "POST",
    url: "/me/phone-change",
    headers: { authorization: `Bearer ${token}` },
    payload: { newPhone: "13900005555", personId: h.seed.ids.teacherPerson },
  });
  // oneKidPerson 已在上面的用例换过号，仍可再次发起（无 pending）
  assert.equal(response.statusCode, 200);

  const raw = await h.raw.raw();
  const row = await raw.query<{ person_id: string }>(
    `select person_id from phone_change where new_phone_masked = '139****5555'`,
  );
  assert.equal(row.rows[0]?.person_id, h.seed.ids.oneKidPerson, "不得替他人发起");
});

test("未带服务凭证不能审批换号", async () => {
  const raw = await h.raw.raw();
  const pending = await raw.query<{ change_id: string }>(
    `select change_id from phone_change where status = 'pending' limit 1`,
  );
  const changeId = pending.rows[0]!.change_id;
  const denied = await app.inject({
    method: "POST",
    url: `/internal/keycloak/phone-changes/${changeId}/approve`,
    payload: { actorPersonId: h.seed.ids.teacherPerson },
  });
  assert.equal(denied.statusCode, 401);
});

test("审计记录前后脱敏号，不含明文", async () => {
  const raw = await h.raw.raw();
  const rows = await raw.query<{ action: string; detail: Record<string, unknown> }>(
    `select action, detail from audit_log
      where action like 'phone_change.%' order by occurred_at`,
  );
  const actions = rows.rows.map((row) => row.action);
  assert.ok(actions.includes("phone_change.requested"));
  assert.ok(actions.includes("phone_change.approved"));
  assert.ok(actions.includes("phone_change.rejected"));

  const serialized = JSON.stringify(rows.rows);
  assert.ok(!serialized.includes(NEW_PHONE), "审计不得出现明文手机号");
  assert.ok(serialized.includes("139****1111"), "审计应保留脱敏号便于核对");
});
