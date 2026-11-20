import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { harness, type TestHarness } from "./helpers.ts";
import { AppError } from "../src/domain/errors.ts";
import { newId } from "../src/store/db.ts";

let h: TestHarness;

before(async () => {
  h = await harness();
});

after(async () => {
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

test("用户登出：委托 Keycloak 终止单个会话，残留上限等于 access TTL", async () => {
  const token = await staffToken();
  const result = await h.logout.logout({ token, meta: h.meta });
  assert.equal(result.tier, "L1+L5");
  assert.ok(result.residualSeconds <= h.config.accessTokenTtlSeconds);
  assert.equal(result.revokedTokens, 0, "broker 不再维护本地撤销表");
  assert.equal(h.keycloakAdmin.calls.at(-1)?.action, "terminateSession");

  const rows = await (await h.raw.raw()).query<{ result: string }>(
    "select result from logout_job where job_id = $1",
    [result.jobId],
  );
  assert.equal(rows.rows[0]!.result, "done");
});

test("管理员动作 A：调用 Keycloak 终止该人全部会话", async () => {
  const result = await h.logout.adminTerminate({
    personId: h.seed.ids.teacherPerson,
    action: "A",
    actorPersonId: h.seed.ids.parentPerson,
    meta: h.meta,
  });
  assert.equal(result.tier, "L1+L5");
  assert.ok(h.keycloakAdmin.calls.some((call) => call.action === "terminateAllSessions"));
});

test("管理员动作 B：只按 sid 终止单个 Keycloak 会话", async () => {
  const sid = newId();
  await h.logout.adminTerminate({
    personId: h.seed.ids.teacherPerson,
    sid,
    action: "B",
    actorPersonId: h.seed.ids.parentPerson,
    meta: h.meta,
  });
  assert.deepEqual(h.keycloakAdmin.calls.at(-1), {
    action: "terminateSession",
    personId: h.seed.ids.teacherPerson,
    sid,
  });
});

test("管理员动作 C：调用 Keycloak 全局登出，但残留仍按 access TTL 记录", async () => {
  const result = await h.logout.adminTerminate({
    personId: h.seed.ids.teacherPerson,
    action: "C",
    actorPersonId: h.seed.ids.parentPerson,
    meta: h.meta,
  });
  assert.equal(result.residualSeconds, h.config.accessTokenTtlSeconds);
  assert.ok(
    h.keycloakAdmin.calls.some((call) => call.action === "terminateAllRealmSessions"),
  );
});

test("缺少 sid 的动作 B 不能伪装成成功", async () => {
  await assert.rejects(
    h.logout.adminTerminate({
      personId: h.seed.ids.teacherPerson,
      action: "B",
      sid: null,
      actorPersonId: h.seed.ids.parentPerson,
      meta: h.meta,
    }),
    /action B requires/,
  );
});

test("已签发 token 在 TTL 内仍可验签：L5 残留必须如实记为 TTL，而不是谎称即时撤销", async () => {
  const token = await staffToken();
  const claims = await h.verifier.verify(token);
  const result = await h.logout.logout({ token, meta: h.meta });
  assert.ok(result.residualSeconds > 0);
  assert.equal((await h.verifier.verify(token)).sub, claims.sub);
});

test("Keycloak 签发 token 缺 guardian.current_student_id 时 fail closed", async () => {
  const token = await h.issueToken({
    sub: h.seed.ids.parentPerson,
    personaId: h.seed.ids.parentGuardianPersona,
    activePersona: "guardian",
    currentStudentId: null,
  });
  await assert.rejects(
    h.verifier.verify(token),
    (error: unknown) => error instanceof AppError && error.code === "GUARDIAN_CHILD_CONTEXT_REQUIRED",
  );
});

test("切身份后旧 token 的 persona 不会自动变成新 persona；由 Keycloak 重签 token", async () => {
  const oldToken = await h.issueToken({
    sub: h.seed.ids.teacherPerson,
    personaId: h.seed.ids.teacherStaffPersona,
    activePersona: "staff",
    currentStudentId: null,
  });
  const newToken = await h.issueToken({
    sub: h.seed.ids.teacherPerson,
    personaId: h.seed.ids.teacherGuardianPersona,
    activePersona: "guardian",
    currentStudentId: h.seed.ids.child3,
  });
  const oldClaims = await h.verifier.verify(oldToken);
  const newClaims = await h.verifier.verify(newToken);
  assert.equal(oldClaims.sub, newClaims.sub);
  assert.notEqual(oldClaims.persona_id, newClaims.persona_id);
  assert.notEqual(oldClaims.active_persona, newClaims.active_persona);
});
