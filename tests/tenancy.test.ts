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
