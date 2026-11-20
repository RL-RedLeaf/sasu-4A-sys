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

/**
 * 回归：事务句柄曾经挂在 GuardedDatabase 的实例字段上，
 * 两个并发租户会复用同一个事务连接，第二个租户读到第一个租户的行。
 */
test("并发请求的租户上下文互不串用", async () => {
  const readAll = (tenantId: string) =>
    withTenant(tenantId, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return h.guarded.query<{ tenant_id: string }>("select tenant_id from person");
    });

  const rounds = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      index % 2 === 0
        ? readAll(h.config.tenantId).then((rows) => ({ tenantId: h.config.tenantId, rows }))
        : readAll(TENANT_B).then((rows) => ({ tenantId: TENANT_B, rows })),
    ),
  );

  for (const round of rounds) {
    assert.ok(round.rows.length > 0, "并发下不应读到空结果");
    assert.ok(
      round.rows.every((row) => row.tenant_id === round.tenantId),
      `租户 ${round.tenantId} 读到了其他租户的行`,
    );
  }
});

test("并发首次登录不会双花同一认领码", async () => {
  const h2 = await harness();
  try {
    const attempts = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        h2.directory.claim({
          phone: "13800000003",
          claimCode: "WXYZ-6789",
          password: "NewPassw0rd",
          meta: h2.meta,
        }),
      ),
    );
    const succeeded = attempts.filter((attempt) => attempt.status === "fulfilled");
    assert.equal(succeeded.length, 1, "认领码只能被成功使用一次");
  } finally {
    await (await h2.raw.raw()).close();
  }
});
