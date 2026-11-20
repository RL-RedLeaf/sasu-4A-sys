import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { SignJWT } from "jose";
import { harness, type TestHarness } from "./helpers.ts";
import { CLAIM_CODES, PHONES } from "./support/fixtures.ts";
import { withTenant } from "../src/store/db.ts";
import { AppError } from "../src/domain/errors.ts";

let h: TestHarness;

before(async () => {
  h = await harness();
});

after(async () => {
  await (await h.raw.raw()).close();
});

async function identityOf(phone: string) {
  const identity = await h.directory.lookupByLogin({ phone });
  assert.ok(identity, `${phone} 应能在目录中找到`);
  return identity;
}

test("教师兼家长：Keycloak 目录返回两个 persona，broker 不替用户选默认身份", async () => {
  const identity = await identityOf(PHONES.teacherParent);
  assert.deepEqual(identity.personas.map((p) => p.type).sort(), ["guardian", "staff"]);

  const selected = await h.directory.resolvePersona({
    personId: identity.personId,
    personaId: h.seed.ids.teacherStaffPersona,
    studentId: null,
  });
  assert.equal(selected.persona.type, "staff");
  assert.equal(selected.currentStudentId, null);
});

test("非家长 persona 不能夹带 studentId，不能静默忽略越权上下文", async () => {
  const identity = await identityOf(PHONES.teacherParent);
  await assert.rejects(
    h.directory.resolvePersona({
      personId: identity.personId,
      personaId: h.seed.ids.teacherStaffPersona,
      studentId: h.seed.ids.child1,
    }),
    (error: unknown) => error instanceof AppError && error.httpStatus === 400,
  );
});

test("家长 3 个孩子：同一 sub、恒为 guardian，切换孩子只变 current_student_id", async () => {
  const identity = await identityOf(PHONES.parentTwoKids);
  const first = await h.directory.resolvePersona({
    personId: identity.personId,
    personaId: h.seed.ids.parentGuardianPersona,
    studentId: h.seed.ids.child1,
  });
  const children = await h.directory.children({
    personId: identity.personId,
    personaId: first.persona.personaId,
    currentStudentId: first.currentStudentId,
  });
  assert.equal(children.children.length, 3);
  assert.equal(children.children.filter((c) => c.current).length, 1);

  const second = await h.directory.resolvePersona({
    personId: identity.personId,
    personaId: h.seed.ids.parentGuardianPersona,
    studentId: h.seed.ids.child2,
  });

  const beforeToken = await h.issueToken({
    sub: identity.personId,
    personaId: first.persona.personaId,
    activePersona: "guardian",
    currentStudentId: first.currentStudentId,
  });
  const afterToken = await h.issueToken({
    sub: identity.personId,
    personaId: second.persona.personaId,
    activePersona: "guardian",
    currentStudentId: second.currentStudentId,
  });
  const before = await h.verifier.verify(beforeToken);
  const after = await h.verifier.verify(afterToken);
  assert.equal(before.sub, after.sub, "切换孩子不能改 sub");
  assert.equal(after.active_persona, "guardian");
  assert.equal(after.current_student_id, h.seed.ids.child2);
});

test("家长选择他人孩子：必须 403，不能 200/302/500", async () => {
  const identity = await identityOf(PHONES.parentTwoKids);
  await assert.rejects(
    h.directory.resolvePersona({
      personId: identity.personId,
      personaId: h.seed.ids.parentGuardianPersona,
      studentId: h.seed.ids.outsiderChild,
    }),
    (error: unknown) => error instanceof AppError && error.httpStatus === 403,
  );
});

test("家长访问非当前孩子数据：403，且由服务端判定", async () => {
  const identity = await identityOf(PHONES.parentTwoKids);
  const token = await h.issueToken({
    sub: identity.personId,
    personaId: h.seed.ids.parentGuardianPersona,
    activePersona: "guardian",
    currentStudentId: h.seed.ids.child1,
  });
  const claims = await h.verifier.verify(token);
  await assert.rejects(
    withTenant(h.config.tenantId, () =>
      h.guarded.transaction((tx) =>
        h.directory.authorizeStudentAccess(tx, claims, h.seed.ids.outsiderChild),
      ),
    ),
    (error: unknown) => error instanceof AppError && error.code === "FORBIDDEN_RESOURCE",
  );
});

test("家长 persona 不能拿别人的 student persona 当自己", async () => {
  const identity = await identityOf(PHONES.parentTwoKids);
  const token = await h.issueToken({
    sub: identity.personId,
    personaId: h.seed.ids.parentGuardianPersona,
    activePersona: "guardian",
    currentStudentId: h.seed.ids.child1,
  });
  const claims = await h.verifier.verify(token);
  await assert.rejects(
    withTenant(h.config.tenantId, () =>
      h.guarded.transaction((tx) =>
        h.directory.authorizeStudentAccess(
          tx,
          { ...claims, active_persona: "student" },
          h.seed.ids.child1,
        ),
      ),
    ),
    (error: unknown) => error instanceof AppError && error.httpStatus === 403,
  );
});

test("首次登录：认领码只能用一次，第二次必须失败", async () => {
  const identity = await h.directory.claim({
    phone: PHONES.parentOneKid,
    claimCode: CLAIM_CODES.parentOneKid,
    password: "NewPassw0rd",
    meta: h.meta,
  });
  assert.equal(identity.personas.length, 1);
  await assert.rejects(
    h.directory.claim({
      phone: PHONES.parentOneKid,
      claimCode: CLAIM_CODES.parentOneKid,
      password: "NewPassw0rd",
      meta: h.meta,
    }),
    (error: unknown) => error instanceof AppError && error.code === "CLAIM_REJECTED",
  );
});

test("首次登录：认领码错误与账号不存在给同一提示，不暴露账号是否存在", async () => {
  const wrong = await h.directory
    .claim({
      phone: PHONES.parentOneKid,
      claimCode: "ZZZZ-ZZZZ",
      password: "NewPassw0rd",
      meta: h.meta,
    })
    .catch((error: unknown) => error);
  const missing = await h.directory
    .claim({
      phone: PHONES.stranger,
      claimCode: "ZZZZ-ZZZZ",
      password: "NewPassw0rd",
      meta: h.meta,
    })
    .catch((error: unknown) => error);
  assert.ok(wrong instanceof AppError);
  assert.ok(missing instanceof AppError);
  assert.equal(wrong.publicMessage, missing.publicMessage);
});

test("二次放号：旧号换人后不能再定位到前用户账号（AC-06）", async () => {
  const target = "13800000009";
  await (await h.raw.raw()).query(
    `update person set phone_hash = $1, phone_masked = $2 where person_id = $3`,
    ["deadbeef", "138****0009", h.seed.ids.parentPerson],
  );
  assert.equal(await h.directory.lookupByLogin({ phone: target }), null);
});

test("broker 不接受自己用 HS256 签发的 token（杜绝第二个 IdP）", async () => {
  const token = await new SignJWT({
    tenant_id: h.config.tenantId,
    persona_id: h.seed.ids.teacherStaffPersona,
    active_persona: "staff",
    current_student_id: null,
    sid: crypto.randomUUID(),
    auth_epoch: 1,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(h.seed.ids.teacherPerson)
    .setIssuer(h.config.keycloakIssuer)
    .setAudience(h.config.keycloakAudience)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(new TextEncoder().encode("not-a-keycloak-key-0123456789abcdef"));

  await assert.rejects(
    h.verifier.verify(token),
    (error: unknown) => error instanceof AppError && error.code === "INVALID_TOKEN",
  );
});

test("Keycloak token TTL 超过 300 秒必须拒绝，避免登出残留被配置悄悄放大", async () => {
  const token = await h.issueToken({
    sub: h.seed.ids.teacherPerson,
    personaId: h.seed.ids.teacherStaffPersona,
    activePersona: "staff",
    currentStudentId: null,
    expiresInSeconds: 301,
  });
  await assert.rejects(
    h.verifier.verify(token),
    (error: unknown) => error instanceof AppError && error.code === "TOKEN_TTL_TOO_LONG",
  );
});

test("非 guardian token 不能携带 current_student_id", async () => {
  const token = await h.issueToken({
    sub: h.seed.ids.teacherPerson,
    personaId: h.seed.ids.teacherStaffPersona,
    activePersona: "staff",
    currentStudentId: h.seed.ids.child1,
  });
  await assert.rejects(
    h.verifier.verify(token),
    (error: unknown) => error instanceof AppError && error.code === "INVALID_TOKEN",
  );
});

test("鉴权日志不可篡改、不可删除", async () => {
  const raw = await h.raw.raw();
  await assert.rejects(raw.exec("update audit_log set action = 'tampered'"), /append-only/);
  await assert.rejects(raw.exec("delete from audit_log"), /append-only/);
});
