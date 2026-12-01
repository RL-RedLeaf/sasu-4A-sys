import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { harness, type TestHarness } from "./helpers.ts";
import { TENANT_B } from "./support/fixtures.ts";
import { withTenant } from "../src/store/db.ts";

let h: TestHarness;

before(async () => {
  h = await harness();
});

after(async () => {
  await (await h.raw.raw()).close();
});

test("租户 A 的应用角色看不到租户 B 的行", async () => {
  const rows = await withTenant(h.config.tenantId, () =>
    h.guarded.query<{ tenant_id: string }>("select tenant_id from person"),
  );
  assert.ok(rows.length > 0);
  assert.ok(rows.every((row) => row.tenant_id === h.config.tenantId));
});

test("切到租户 B 只能看到 B 的行，A 的行不可见", async () => {
  const rows = await withTenant(TENANT_B, () =>
    h.guarded.query<{ tenant_id: string }>("select tenant_id from person"),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.tenant_id, TENANT_B);
});

test("跨租户写入被 RLS with check 挡住", async () => {
  await assert.rejects(
    withTenant(h.config.tenantId, () =>
      h.guarded.transaction((tx) =>
        tx.query(
          `insert into person (person_id, tenant_id, phone_hash, phone_masked)
           values ('01930000-0000-7000-8000-0000000000ff', $1, 'h', '139****0000')`,
          [TENANT_B],
        ),
      ),
    ),
    /row-level security|new row violates/i,
  );
});

test("未开租户上下文直接查询：拒绝执行，而不是全表放行", async () => {
  await assert.rejects(
    h.guarded.query("select * from person"),
    /no tenant scope/,
  );
});

test("外部身份四位组唯一，钉钉同一个 userId 不能绑两个人", async () => {
  const raw = await h.raw.raw();
  const tenant = h.config.tenantId;
  const insert = (personId: string) =>
    raw.query(
      `insert into external_identity
         (external_identity_id, tenant_id, person_id, source_system, id_type,
          external_scope, external_id_norm)
       values ($1, $2, $3, 'dingtalk', 'user_id', 'corp-demo', 'user-001')`,
      [crypto.randomUUID(), tenant, personId],
    );
  await insert(h.seed.ids.parentPerson);
  await assert.rejects(insert(h.seed.ids.oneKidPerson), /four_tuple_uq|duplicate/i);
});

test("钉钉固定落两行：user_id+corpId 与 union_id+app_scope 互不冲突", async () => {
  const raw = await h.raw.raw();
  const tenant = h.config.tenantId;
  const personId = h.seed.ids.parentPerson;
  await raw.query(
    `insert into external_identity
       (external_identity_id, tenant_id, person_id, source_system, id_type,
        external_scope, external_id_norm)
     values ($1, $2, $3, 'dingtalk', 'union_id', 'app-demo', 'union-001')`,
    [crypto.randomUUID(), tenant, personId],
  );
  const rows = await raw.query<{ id_type: string }>(
    `select id_type from external_identity where person_id = $1 order by id_type`,
    [personId],
  );
  assert.deepEqual(rows.rows.map((r) => r.id_type), ["union_id", "user_id"]);
});

test("同一外部身份四位组可在不同租户各绑一次（唯一键已含 tenant_id）", async () => {
  const raw = await h.raw.raw();
  const insert = (tenantId: string, personId: string) =>
    raw.query(
      `insert into external_identity
         (external_identity_id, tenant_id, person_id, source_system, id_type,
          external_scope, external_id_norm)
       values ($1, $2, $3, 'dingtalk', 'user_id', 'corp-shared', 'user-shared')`,
      [crypto.randomUUID(), tenantId, personId],
    );

  await insert(h.config.tenantId, h.seed.ids.teacherPerson);
  await insert(TENANT_B, h.seed.ids.otherTenantPerson);

  const rows = await raw.query<{ tenant_id: string }>(
    `select tenant_id from external_identity
      where external_scope = 'corp-shared' and external_id_norm = 'user-shared'
      order by tenant_id`,
  );
  assert.equal(rows.rows.length, 2, "两个租户应各有一行，互不冲突");
  assert.deepEqual(
    rows.rows.map((row) => row.tenant_id).sort(),
    [h.config.tenantId, TENANT_B].sort(),
  );
});

test("应用登记按租户隔离：同名 app 可跨租户登记，跨租户引用被复合外键拒绝", async () => {
  const raw = await h.raw.raw();
  const insertApp = (appId: string, tenantId: string, name: string) =>
    raw.query(
      `insert into app_registry (app_id, tenant_id, name, protocol)
       values ($1, $2, $3, 'oidc')`,
      [appId, tenantId, name],
    );

  // 同名应用在两个租户各登记一次：主键是 (tenant_id, app_id)
  await insertApp("shared-app", h.config.tenantId, "租户 A 的应用");
  await insertApp("shared-app", TENANT_B, "租户 B 的应用");
  const shared = await raw.query("select 1 from app_registry where app_id = 'shared-app'");
  assert.equal(shared.rows.length, 2);

  // 只属于租户 A 的应用，租户 B 的登出目标不能引用
  await insertApp("only-a", h.config.tenantId, "仅 A");
  const jobId = crypto.randomUUID();
  await raw.query(
    `insert into logout_job (job_id, tenant_id, person_id, triggered_by, action)
     values ($1, $2, $3, 'admin', 'B')`,
    [jobId, h.config.tenantId, h.seed.ids.teacherPerson],
  );
  await assert.rejects(
    raw.query(
      `insert into logout_target (tenant_id, job_id, app_id, tier)
       values ($1, $2, 'only-a', 'L1')`,
      [TENANT_B, jobId],
    ),
    /foreign key|violates/i,
  );
  await raw.query(
    `insert into logout_target (tenant_id, job_id, app_id, tier)
     values ($1, $2, 'only-a', 'L1')`,
    [h.config.tenantId, jobId],
  );
});
