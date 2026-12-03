import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { harness, type TestHarness } from "./helpers.ts";
import { buildApp } from "../src/http/appFactory.ts";
import { LoginTicketService } from "../src/service/loginTicketService.ts";
import { verifyPassword } from "../src/domain/password.ts";
import { hashLogin } from "../src/domain/phone.ts";
import { uuidv7 } from "../src/domain/uuidv7.ts";
import { formatClaimCode, hashClaimCode, normalizeClaimCode } from "../src/domain/claimCode.ts";
import { CLAIM_CODES, PHONES } from "./support/fixtures.ts";

/**
 * P2：学生派生登录名（`家长号.序号`）+ 学生入口解析 + 换号级联。
 *
 * 关键不变量：
 * 1. 派生名分配后立刻可用（lookupByLogin 能查到该学生）；
 * 2. 同一家长名下序号递增，且跳过已被占用的登录名；
 * 3. 有本人号的学生不参与派生（一人一名）；
 * 4. resolve 不泄露 person_id / 班级，失败统一 404；
 * 5. 家长换号时派生名跟着变，旧名立即失效；拒绝则不变。
 */
let h: TestHarness;
let app: FastifyInstance;

/** 内部接口凭证，与 config.internalApiToken 一致。 */
const internal = () => ({ "x-sasu-internal-token": h.config.internalApiToken });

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

  // 种子里的 issued 码只为 auth 测试准备；这里作废，避免干扰派生/认领场景。
  await (await h.raw.raw()).query(
    `update claim_code set status = 'revoked' where tenant_id = $1`,
    [h.config.tenantId],
  );
});

after(async () => {
  await app.close();
  await (await h.raw.raw()).close();
});

const derive = (body: Record<string, unknown>) =>
  app.inject({
    method: "POST",
    url: "/internal/keycloak/student-logins/derive",
    headers: internal(),
    payload: body,
  });

const resolve = (body: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/auth/resolve-student-login", payload: body });

/** 夹具里的 `ids.childN` 是 student_id；这里换成学生本人的 person_id。 */
async function personIdOf(studentId: string): Promise<string> {
  const raw = await h.raw.raw();
  const rows = await raw.query<{ person_id: string }>(
    `select pa.person_id from student s join persona pa on pa.persona_id = s.persona_id
      where s.student_id = $1 and s.tenant_id = $2`,
    [studentId, h.config.tenantId],
  );
  return rows.rows[0]!.person_id;
}

test("无内部凭证不能分配派生登录名", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/internal/keycloak/student-logins/derive",
    payload: { studentId: h.seed.ids.child2, guardianPhone: PHONES.parentTwoKids },
  });
  assert.equal(response.statusCode, 401);
});

test("给无号学生分配 家长号.1，且立即能按登录名查到该学生", async () => {
  const response = await derive({
    studentId: h.seed.ids.child2,
    guardianPhone: PHONES.parentTwoKids,
    actorPersonId: h.seed.ids.teacherPerson,
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().loginName, `${PHONES.parentTwoKids}.1`);
  assert.equal(response.json().slot, 1);

  const identity = await h.directory.lookupByLogin({ login: `${PHONES.parentTwoKids}.1` });
  assert.equal(identity?.personId, await personIdOf(h.seed.ids.child2));
  assert.deepEqual(identity?.personas.map((p) => p.type), ["student"]);
});

test("同一家长的第二个孩子拿 .2，序号不重复", async () => {
  const response = await derive({
    studentId: h.seed.ids.child3,
    guardianPhone: PHONES.parentTwoKids,
    actorPersonId: h.seed.ids.teacherPerson,
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().loginName, `${PHONES.parentTwoKids}.2`);
});

test("已有本人手机号的学生不参与派生（一人一名）", async () => {
  const response = await derive({
    studentId: h.seed.ids.child1,
    guardianPhone: PHONES.parentOneKid,
    actorPersonId: h.seed.ids.teacherPerson,
  });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().code, "LOGIN_NAME_EXISTS");
});

test("手机号不是该学生的监护人时拒绝", async () => {
  // 13800000003 是 child1 的监护人，不是 outsiderChild 的
  const response = await derive({
    studentId: h.seed.ids.outsiderChild,
    guardianPhone: PHONES.parentOneKid,
    actorPersonId: h.seed.ids.teacherPerson,
  });
  assert.equal(response.statusCode, 403);
  assert.equal(response.json().code, "GUARDIAN_MISMATCH");
});

test("登录名被占用时顺延取号，不撞唯一索引", async () => {
  const raw = await h.raw.raw();
  // 让 parentOneKid 成为 outsiderChild 的监护人（种子里它只监护 child1）
  await raw.query(
    `insert into guardian_relation
       (relation_id, tenant_id, guardian_persona_id, student_id, relation_code, source_batch_id)
     values ($1, $2, $3, $4, 'mother', 'collision-batch')`,
    [uuidv7(), h.config.tenantId, h.seed.ids.oneKidGuardianPersona, h.seed.ids.outsiderChild],
  );

  // 手工占掉 13800000003.1（模拟号码回收后新家庭已用掉这个登录名）
  await raw.query(
    `insert into person (person_id, tenant_id, phone_hash, phone_masked, status)
     values ($1, $2, $3, '138****0003.1', 'active')`,
    [
      uuidv7(),
      h.config.tenantId,
      hashLogin(`${PHONES.parentOneKid}.1`, h.config.phonePepper),
    ],
  );

  const response = await derive({
    studentId: h.seed.ids.outsiderChild,
    guardianPhone: PHONES.parentOneKid,
    actorPersonId: h.seed.ids.teacherPerson,
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().loginName, `${PHONES.parentOneKid}.2`);
});

test("学生入口：有本人号的学生直接返回自己的号，无需姓名", async () => {
  const response = await resolve({ phone: PHONES.studentSelf });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().mode, "self");
  assert.equal(response.json().loginName, PHONES.studentSelf);
});

test("学生入口：家长号先要姓名，不返回学生名单", async () => {
  const response = await resolve({ phone: PHONES.parentTwoKids });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { mode: "need_name" });
});

test("学生入口：家长号 + 姓名返回对应派生登录名", async () => {
  const response = await resolve({
    phone: PHONES.parentTwoKids,
    studentName: "示例·丙同学",
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().mode, "family");
  assert.equal(response.json().loginName, `${PHONES.parentTwoKids}.2`);
});

test("学生入口：姓名不匹配统一 404，不区分「没这个学生」和「姓名错」", async () => {
  const wrongName = await resolve({
    phone: PHONES.parentTwoKids,
    studentName: "示例·不存在",
  });
  const unknownPhone = await resolve({ phone: "13900000000" });
  assert.equal(wrongName.statusCode, 404);
  assert.equal(unknownPhone.statusCode, 404);
  assert.equal(wrongName.json().message, unknownPhone.json().message);
});

test("学生入口：不接受带后缀的输入（前端负责拼，后端只认纯号）", async () => {
  const response = await resolve({ phone: `${PHONES.parentTwoKids}.1` });
  assert.equal(response.statusCode, 400);
});

test("派生登录名可以认领：设密码后能校验通过", async () => {
  const raw = await h.raw.raw();
  const code = "DERIVE01";
  // ids.child2 是 student_id；claim_code 关联的是学生本人的 person_id
  const personRow = await raw.query<{ person_id: string }>(
    `select pa.person_id from student s join persona pa on pa.persona_id = s.persona_id
      where s.student_id = $1 and s.tenant_id = $2`,
    [h.seed.ids.child2, h.config.tenantId],
  );
  const studentPersonId = personRow.rows[0]!.person_id;

  await raw.query(
    `insert into claim_code (claim_id, tenant_id, person_id, code_hash, batch_id, expires_at)
     values ($1, $2, $3, $4, 'derive-batch', now() + interval '7 days')`,
    [
      uuidv7(),
      h.config.tenantId,
      studentPersonId,
      await hashClaimCode(normalizeClaimCode(formatClaimCode(code))),
    ],
  );

  const identity = await h.directory.claim({
    phone: `${PHONES.parentTwoKids}.1`,
    claimCode: formatClaimCode(code),
    password: "Passw0rd!",
    meta: h.meta,
  });
  assert.equal(identity.personId, studentPersonId);

  const rows = await raw.query<{ password_hash: string }>(
    `select password_hash from credential where person_id = $1 and tenant_id = $2`,
    [studentPersonId, h.config.tenantId],
  );
  assert.ok(await verifyPassword(rows.rows[0]!.password_hash, "Passw0rd!"));
});

test("家长换号：派生登录名级联到新号，旧登录名立即失效", async () => {
  const raw = await h.raw.raw();
  const newPhone = "13900000001";
  const child2Person = await personIdOf(h.seed.ids.child2);
  const child3Person = await personIdOf(h.seed.ids.child3);

  const requested = await h.phoneChanges.request({
    personId: h.seed.ids.parentPerson,
    newPhone,
    meta: h.meta,
  });

  // 申请阶段不写学生记录：明文预计算结果只存在 phone_change 里
  const before = await h.directory.lookupByLogin({ login: `${PHONES.parentTwoKids}.1` });
  assert.equal(before?.personId, child2Person);

  await h.phoneChanges.approve({
    changeId: requested.changeId,
    actorPersonId: h.seed.ids.teacherPerson,
    meta: h.meta,
  });

  const cascaded2 = await h.directory.lookupByLogin({ login: `${newPhone}.1` });
  const cascaded3 = await h.directory.lookupByLogin({ login: `${newPhone}.2` });
  assert.equal(cascaded2?.personId, child2Person);
  assert.equal(cascaded3?.personId, child3Person);

  const old2 = await h.directory.lookupByLogin({ login: `${PHONES.parentTwoKids}.1` });
  const old3 = await h.directory.lookupByLogin({ login: `${PHONES.parentTwoKids}.2` });
  assert.equal(old2, null);
  assert.equal(old3, null);

  // 审计里只有脱敏串，没有明文新号
  const audit = await raw.query<{ detail: unknown }>(
    `select detail from audit_log
      where tenant_id = $1 and action = 'phone_change.approved'
      order by occurred_at desc limit 1`,
    [h.config.tenantId],
  );
  assert.ok(!JSON.stringify(audit.rows[0]!.detail).includes(newPhone));
});

test("家长换号被拒绝时，派生登录名保持原样", async () => {
  const requested = await h.phoneChanges.request({
    personId: h.seed.ids.parentPerson,
    newPhone: "13900000002",
    meta: h.meta,
  });
  await h.phoneChanges.reject({
    changeId: requested.changeId,
    actorPersonId: h.seed.ids.teacherPerson,
    reason: "核验未通过",
    meta: h.meta,
  });

  const stillOld = await h.directory.lookupByLogin({ login: "13900000001.1" });
  assert.equal(stillOld?.personId, await personIdOf(h.seed.ids.child2));
});
