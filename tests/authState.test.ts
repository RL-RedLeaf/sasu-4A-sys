import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { harness, type TestHarness } from "./helpers.ts";
import { PgAuthStateStore } from "../src/broker/connectors/pgAuthStateStore.ts";
import { createHash } from "node:crypto";

let h: TestHarness;
let store: PgAuthStateStore;

before(async () => {
  h = await harness();
  store = new PgAuthStateStore({ db: h.raw, sourceSystem: "dingtalk" });
});

after(async () => {
  await (await h.raw.raw()).close();
});

test("auth state 并发消费只有一个成功", async () => {
  await store.create({ state: "state-concurrent", expiresAtMs: Date.now() + 300_000 });
  const results = await Promise.all([
    store.consume({ state: "state-concurrent" }),
    store.consume({ state: "state-concurrent" }),
  ]);
  assert.equal(results.filter(Boolean).length, 1);

  const replay = await store.consume({ state: "state-concurrent" });
  assert.equal(replay, false);
});

test("auth state 过期后拒绝使用", async () => {
  await store.create({ state: "state-expired", expiresAtMs: Date.now() + 60_000 });
  const raw = await h.raw.raw();
  await raw.query(
    `update auth_state
        set expires_at = now() - interval '1 second'
      where state_hash = $1`,
    [createHash("sha256").update("state:state-expired").digest("hex")],
  );
  assert.equal(await store.consume({ state: "state-expired" }), false);
});

test("auth state 明文不落库，只存哈希", async () => {
  await store.create({ state: "state-plaintext-check", expiresAtMs: Date.now() + 300_000 });
  const raw = await h.raw.raw();
  const rows = await raw.query<{ state_hash: string }>(
    `select state_hash from auth_state
      where source_system = 'dingtalk'
        and payload->>'kind' = 'state'`,
  );
  const expected = createHash("sha256").update("state:state-plaintext-check").digest("hex");
  assert.ok(rows.rows.some((row) => row.state_hash === expected));
  assert.equal(
    JSON.stringify(rows.rows).includes("state-plaintext-check"),
    false,
  );
});

test("authCode 并发标记时第一个成功，重放失败", async () => {
  const results = await Promise.all([
    store.markAuthCodeUsed({ authCode: "auth-code-concurrent" }),
    store.markAuthCodeUsed({ authCode: "auth-code-concurrent" }),
  ]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(await store.markAuthCodeUsed({ authCode: "auth-code-concurrent" }), false);
});
