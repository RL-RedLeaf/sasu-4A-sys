import { test } from "node:test";
import assert from "node:assert/strict";
import { KeycloakAdminClient } from "../src/keycloak/adminClient.ts";

test("Keycloak Admin 客户端按 person_id 查到 Keycloak user id 后终止单个会话", async () => {
  const calls: Array<{ method?: string; url: string }> = [];
  const client = new KeycloakAdminClient({
    adminBaseUrl: "https://sso.test.invalid/admin/realms/sasu",
    tokenUrl: "https://sso.test.invalid/realms/sasu/protocol/openid-connect/token",
    clientId: "sasu-broker-admin",
    clientSecret: "admin-secret",
    now: () => 1_000,
    fetchImpl: async (input, init) => {
      calls.push({ method: init?.method, url: String(input) });
      if (String(input).endsWith("/protocol/openid-connect/token")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ access_token: "admin-token", expires_in: 60 }),
        };
      }
      if (String(input).includes("/users?username=")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify([{ id: "f:storage-component:person-id" }]),
        };
      }
      return { ok: true, status: 204, text: async () => "" };
    },
  });

  await client.terminateSession("person-id", "sid-1");
  await client.terminateAllSessions("person-id");
  await client.terminateAllRealmSessions();

  assert.equal(
    calls.filter((call) => call.url.endsWith("/protocol/openid-connect/token")).length,
    1,
    "admin token 应按 expires_in 缓存，不能每个请求换一次",
  );
  assert.ok(
    calls.some(
      (call) =>
        call.method === "DELETE" &&
        call.url.endsWith("/sessions/sid-1"),
    ),
  );
  assert.ok(
    calls.some(
      (call) =>
        call.method === "POST" &&
        call.url.endsWith("/users/f:storage-component:person-id/logout"),
    ),
    "federated user id 的冒号必须保留，不能编码成 %3A",
  );
  assert.ok(
    !calls.some(
      (call) =>
        call.method === "DELETE" &&
        call.url.includes("/users/f:storage-component:person-id/sessions/"),
    ),
    "动作 B 不应依赖用户 id 路径",
  );
  assert.ok(
    calls.some(
      (call) =>
        call.method === "POST" &&
        call.url.endsWith("/logout-all"),
    ),
  );
});
