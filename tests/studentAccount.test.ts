import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { harness, type TestHarness } from "./helpers.ts";
import { buildApp } from "../src/http/appFactory.ts";
import { LoginTicketService } from "../src/service/loginTicketService.ts";
import { AppError } from "../src/domain/errors.ts";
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

  // 种子自带 issued 码（供 auth 测试消费），这里先作废，模拟"还没发过码"，
  // 否则家长批次会因为"已持码"而全部跳过。
  await (await h.raw.raw()).query(
    `update claim_code set status = 'revoked' where tenant_id = $1`,
    [h.config.tenantId],
  );
});

after(async () => {
  await app.close();
  await (await h.raw.raw()).close();
});

function studentToken() {
  return h.issueToken({
    sub: h.seed.ids.studentPerson1,
    personaId: h.seed.ids.studentPersona1,
    activePersona: "student",
    currentStudentId: null,
  });
}

test("S-01 有本人手机号的学生能在目录里查到，且 persona 是 student", async () => {
  const identity = await h.directory.lookupByLogin({ phone: PHONES.studentSelf });
  assert.ok(identity, "学生本人手机号应能查到账号");
  assert.equal(identity.personId, h.seed.ids.studentPerson1);
  assert.deepEqual(
    identity.personas.map((persona) => persona.type),
    ["student"],
  );

  const selected = await h.directory.resolvePersona({
    personId: h.seed.ids.studentPerson1,
    personaId: h.seed.ids.studentPersona1,
    studentId: null,
  });
  assert.equal(selected.persona.type, "student");
  assert.equal(selected.currentStudentId, null, "学生 persona 不携带 current_student_id");
});

test("S-01b 学生 persona 不能夹带 studentId", async () => {
  await assert.rejects(
    h.directory.resolvePersona({
      personId: h.seed.ids.studentPerson1,
      personaId: h.seed.ids.studentPersona1,
      studentId: h.seed.ids.child1,
    }),
    (error: unknown) => error instanceof AppError && error.httpStatus === 400,
  );
});

test("S-02 学生看自己的数据：放行（修复前这里会 403）", async () => {
  const token = await studentToken();
  const response = await app.inject({
    method: "GET",
    url: `/demo/students/${h.seed.ids.child1}/scores`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(response.statusCode, 200, "学生访问自己的数据必须通过");
  assert.equal(response.json().studentId, h.seed.ids.child1);
});

test("S-03 学生看其他学生的数据：403", async () => {
  const token = await studentToken();
  const response = await app.inject({
    method: "GET",
    url: `/demo/students/${h.seed.ids.child2}/scores`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(response.statusCode, 403);
  assert.equal(response.json().code, "FORBIDDEN_RESOURCE");
});

test("S-03b 学生访问无对应 student 行的 persona：403 而非 500", async () => {
  // 用一个存在但未绑定 student 行的 student persona（构造：直接把 persona_id 换成随机 UUID）
  const token = await h.issueToken({
    sub: h.seed.ids.studentPerson1,
    personaId: crypto.randomUUID(),
    activePersona: "student",
    currentStudentId: null,
  });
  const response = await app.inject({
    method: "GET",
    url: `/demo/students/${h.seed.ids.child1}/scores`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(response.statusCode, 403);
});

test("家长行为不受影响：仍按 current_student_id 判定", async () => {
  const token = await h.issueToken({
    sub: h.seed.ids.parentPerson,
    personaId: h.seed.ids.parentGuardianPersona,
    activePersona: "guardian",
    currentStudentId: h.seed.ids.child1,
  });
  const ok = await app.inject({
    method: "GET",
    url: `/demo/students/${h.seed.ids.child1}/scores`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(ok.statusCode, 200);

  const denied = await app.inject({
    method: "GET",
    url: `/demo/students/${h.seed.ids.child2}/scores`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(denied.statusCode, 403);
});

// ---------------------------------------------------------------- 认领码批次

let studentBatchId = "";
let studentClaimCode = "";

function internal() {
  return { "x-sasu-internal-token": h.config.internalApiToken };
}

test("学生批次只发给有本人手机号的学生，关系列为「本人」", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/internal/keycloak/claim-batches",
    headers: internal(),
    payload: {
      classScope: "三年级2班",
      audience: "student",
      actorPersonId: h.seed.ids.teacherPerson,
      format: "json",
    },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json<{
    batchId: string;
    audience: string;
    recipients: Array<{
      personId: string;
      claimCode: string;
      relations: string[];
      studentNames: string[];
    }>;
  }>();

  assert.equal(body.audience, "student");
  // 三年级2班两个学生里只有 child1 绑了本人手机号
  assert.equal(body.recipients.length, 1);
  assert.equal(body.recipients[0]!.personId, h.seed.ids.studentPerson1);
  assert.deepEqual(body.recipients[0]!.relations, ["本人"]);
  assert.deepEqual(body.recipients[0]!.studentNames, ["示例·甲同学"]);

  studentBatchId = body.batchId;
  studentClaimCode = body.recipients[0]!.claimCode;
});

test("批次详情能看出这是学生批次", async () => {
  const response = await app.inject({
    method: "GET",
    url: `/internal/keycloak/claim-batches/${studentBatchId}`,
    headers: internal(),
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().audience, "student");
  assert.equal(response.json().codeCount, 1);
});

test("学生用认领码完成首次登录，之后可用密码登录", async () => {
  const claimed = await h.directory.claim({
    phone: PHONES.studentSelf,
    claimCode: studentClaimCode,
    password: "StudentPass1",
    meta: h.meta,
  });
  assert.equal(claimed.personId, h.seed.ids.studentPerson1);

  const identity = await h.directory.lookupByLogin({ phone: PHONES.studentSelf });
  assert.ok(identity);
  const verified = await h.directory.verifyPassword({
    personId: identity.personId,
    password: "StudentPass1",
    meta: h.meta,
  });
  assert.equal(verified.valid, true);
  assert.deepEqual(
    verified.personas.map((persona) => persona.type),
    ["student"],
  );
});

test("无本人手机号的班级不发学生码", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/internal/keycloak/claim-batches",
    headers: internal(),
    payload: {
      classScope: "五年级1班",
      audience: "student",
      actorPersonId: h.seed.ids.teacherPerson,
    },
  });
  // 五年级1班的两个学生（乙、丙）都没有本人手机号
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().code, "NO_RECIPIENTS");
});

test("家长批次不受学生手机号影响", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/internal/keycloak/claim-batches",
    headers: internal(),
    payload: {
      classScope: "三年级2班",
      actorPersonId: h.seed.ids.teacherPerson,
      format: "json",
    },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json<{
    audience: string;
    recipients: Array<{ personId: string; relations: string[] }>;
  }>();
  assert.equal(body.audience, "guardian", "不传 audience 时默认家长批次");
  // 三年级2班的两位家长，关系是 father/mother 的中文映射
  assert.equal(body.recipients.length, 2);
  assert.ok(
    body.recipients.every((recipient) => !recipient.relations.includes("本人")),
  );
});

test("非法 audience 被拒绝", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/internal/keycloak/claim-batches",
    headers: internal(),
    payload: {
      classScope: "三年级2班",
      audience: "teacher",
      actorPersonId: h.seed.ids.teacherPerson,
    },
  });
  assert.equal(response.statusCode, 400);
});
