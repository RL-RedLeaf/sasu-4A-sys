import { test } from "node:test";
import assert from "node:assert/strict";
import { uuidv7, uuidVersion } from "../src/domain/uuidv7.ts";
import { hashPhone, maskPhone, normalizePhone } from "../src/domain/phone.ts";
import { generateClaimCode, normalizeClaimCode, assertClaimCodeShape } from "../src/domain/claimCode.ts";
import { assertPasswordPolicy } from "../src/domain/password.ts";
import { loadConfig } from "../src/config.ts";

test("person 主键是 UUIDv7，且不随业务字段变化", () => {
  const id = uuidv7();
  assert.equal(uuidVersion(id), 7);
  assert.equal(uuidVersion(uuidv7(1_700_000_000_000)), 7);
  const early = uuidv7(1_700_000_000_000);
  const late = uuidv7(1_700_000_001_000);
  assert.ok(early < late, "v7 应该按时间自然排序");
  assert.notEqual(uuidv7(1_700_000_000_000), uuidv7(1_700_000_000_000));
});

test("手机号归一：+86 / 空格 / 横线都能收，脱敏串和空串必须拒绝", () => {
  assert.equal(normalizePhone("138 0000 0001"), "13800000001");
  assert.equal(normalizePhone("+86 138-0000-0001"), "13800000001");
  assert.equal(normalizePhone("8613800000001"), "13800000001");
  assert.throws(() => normalizePhone("155****3240"), /手机号格式不正确/);
  assert.throws(() => normalizePhone(""), /手机号格式不正确/);
  assert.throws(() => normalizePhone("12345"), /手机号格式不正确/);
});

test("手机号只落 hash 与脱敏串，hash 带 pepper 不可反推", () => {
  const a = hashPhone("13800000001", "pepper-1-abcdefghijkl");
  const b = hashPhone("13800000001", "pepper-2-abcdefghijkl");
  assert.notEqual(a, b);
  assert.equal(a.length, 64);
  assert.equal(maskPhone("13800000001"), "138****0001");
});

test("认领码：8 位、无易混字符、展示分组", () => {
  for (let i = 0; i < 200; i += 1) {
    const code = generateClaimCode();
    assert.match(code, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    assert.equal(assertClaimCodeShape(code).length, 8);
  }
  assert.equal(normalizeClaimCode(" k7mq 3xp9 "), "K7MQ3XP9");
  assert.throws(() => assertClaimCodeShape("K7MQ-3XP0"), /invalid claim code character/);
});

test("密码策略：≥8 位且同时有字母和数字", () => {
  assert.doesNotThrow(() => assertPasswordPolicy("Passw0rd"));
  assert.throws(() => assertPasswordPolicy("short1"), /至少 8 位/);
  assert.throws(() => assertPasswordPolicy("12345678"), /字母和数字/);
});

test("配置：Keycloak access TTL 不得超过 300 秒，否则登出残留被悄悄放大", () => {
  assert.equal(
    loadConfig({ NODE_ENV: "test", PHONE_HASH_PEPPER: "x".repeat(24) }).accessTokenTtlSeconds,
    300,
  );
  assert.throws(
    () => loadConfig({ ACCESS_TOKEN_TTL_SECONDS: "3600", PHONE_HASH_PEPPER: "x".repeat(24) }),
    /1\.\.300/,
  );
});

test("配置：学校已答复登录后选身份，DEFAULT_PERSONA 必须留空", () => {
  assert.throws(
    () => loadConfig({ DEFAULT_PERSONA: "staff", PHONE_HASH_PEPPER: "x".repeat(24) }),
    /DEFAULT_PERSONA must stay empty/,
  );
});

test("配置：未答复项默认关闭，已答复项默认开启", () => {
  const config = loadConfig({ NODE_ENV: "test", PHONE_HASH_PEPPER: "x".repeat(24) });
  assert.equal(config.smsEnabled, false);
  assert.equal(config.wechatEnabled, false);
  assert.equal(config.personaSwitchEnabled, true);
  assert.equal(config.parentPortalEnabled, true);
});

test("配置：broker 不再持有 token 签名密钥，只配置 Keycloak 验签参数", () => {
  const config = loadConfig({
    NODE_ENV: "test",
    PHONE_HASH_PEPPER: "x".repeat(24),
    KEYCLOAK_ISSUER: "https://sso.test.invalid/realms/sasu",
    KEYCLOAK_AUDIENCE: "sasu-portal",
  });
  assert.equal(config.keycloakIssuer, "https://sso.test.invalid/realms/sasu");
  assert.equal(
    config.keycloakJwksUrl,
    "https://sso.test.invalid/realms/sasu/protocol/openid-connect/certs",
  );
  assert.equal(
    config.keycloakAdminBaseUrl,
    "https://sso.test.invalid/admin/realms/sasu",
  );
  assert.ok(config.internalApiToken.length >= 32);
});

test("配置：auth state 默认使用 PostgreSQL，memory 禁止进生产", () => {
  assert.equal(
    loadConfig({
      NODE_ENV: "test",
      PHONE_HASH_PEPPER: "x".repeat(24),
      DATABASE_URL: "postgres://example.invalid/sasu",
    }).authStateStore,
    "pg",
  );
  assert.equal(
    loadConfig({ NODE_ENV: "test", PHONE_HASH_PEPPER: "x".repeat(24) }).authStateStore,
    "memory",
  );
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: "production",
        PHONE_HASH_PEPPER: "x".repeat(24),
        INTERNAL_API_TOKEN: "i".repeat(32),
        AUTH_STATE_STORE: "memory",
      }),
    /memory is not allowed in production/,
  );
});

test("配置：Keycloak 登录跳转模板必须带 sasu_ticket 占位符", () => {
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: "test",
        PHONE_HASH_PEPPER: "x".repeat(24),
        KEYCLOAK_LOGIN_URL: "https://sso.test.invalid/realms/sasu/protocol/openid-connect/auth",
      }),
    /\{sasu_ticket\}/,
  );
});
