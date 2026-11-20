export const DEMO_TENANT_ID = "01930000-0000-7000-8000-000000000001";

export interface AppConfig {
  tenantId: string;
  databaseUrl: string;
  databaseRole: string;
  /** auth state 存储实现。memory 只允许开发/测试使用。 */
  authStateStore: "memory" | "pg";
  phonePepper: string;
  accessTokenTtlSeconds: number;
  /**
   * Keycloak is the only token issuer. broker 只验证它签发的 JWT，
   * 不再持有任何本地签名密钥。
   */
  keycloakIssuer: string;
  keycloakAudience: string;
  keycloakJwksUrl: string;
  keycloakAdminBaseUrl: string;
  keycloakAdminClientId: string;
  keycloakAdminClientSecret: string;
  /** 可选：把一次性登录票证带回 Keycloak 的登录入口模板。 */
  keycloakLoginUrl: string;
  /**
   * Keycloak SPI / broker 之间的内部调用凭证。生产环境必须通过
   * 网络策略或 mTLS 再包一层，不能只依赖这个共享密钥。
   */
  internalApiToken: string;
  claimTtlDays: number;
  smsEnabled: boolean;
  wechatEnabled: boolean;
  dingtalkEnabled: boolean;
  dingtalkCorpId: string;
  dingtalkClientId: string;
  dingtalkClientSecret: string;
  dingtalkRedirectUrl: string;
  dingtalkApiBaseUrl: string;
  personaSwitchEnabled: boolean;
  parentPortalEnabled: boolean;
  /** 学校已答复"登录后由用户选择身份"，因此默认必须为空。 */
  defaultPersona: string | null;
  maxFailedPerPhone: number;
  phoneWindowSeconds: number;
  maxFailedPerIp: number;
  ipWindowSeconds: number;
}

const MAX_ACCESS_TOKEN_TTL_SECONDS = 300;

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return value === "true" || value === "1";
}

function int(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) throw new Error(`not an integer: ${value}`);
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const isProduction = env.NODE_ENV === "production";
  const pepper = env.PHONE_HASH_PEPPER ?? "";
  if (pepper.length < 16) {
    if (isProduction) throw new Error("PHONE_HASH_PEPPER must be set (>=16 chars) in production");
  }

  const keycloakIssuer =
    env.KEYCLOAK_ISSUER?.trim() || "https://sso.test.invalid/realms/sasu";
  const keycloakAudience = env.KEYCLOAK_AUDIENCE?.trim() || "sasu-portal";
  const keycloakJwksUrl =
    env.KEYCLOAK_JWKS_URL?.trim() ||
    `${keycloakIssuer.replace(/\/+$/, "")}/protocol/openid-connect/certs`;
  const keycloakAdminBaseUrl =
    env.KEYCLOAK_ADMIN_BASE_URL?.trim() ||
    keycloakIssuer.replace("/realms/", "/admin/realms/");
  const keycloakLoginUrl = env.KEYCLOAK_LOGIN_URL?.trim() ?? "";
  if (keycloakLoginUrl && !keycloakLoginUrl.includes("{sasu_ticket}")) {
    throw new Error("KEYCLOAK_LOGIN_URL must contain the {sasu_ticket} placeholder");
  }
  const internalApiToken =
    env.INTERNAL_API_TOKEN?.trim() ||
    (isProduction ? "" : "dev-only-internal-token-0123456789abcdef");
  if (internalApiToken.length < 32 && isProduction) {
    throw new Error("INTERNAL_API_TOKEN must be set (>=32 chars) in production");
  }

  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  const authStateStoreValue = env.AUTH_STATE_STORE?.trim().toLowerCase() ?? "";
  const authStateStore =
    authStateStoreValue === ""
      ? databaseUrl ? "pg" : "memory"
      : authStateStoreValue;
  if (authStateStore !== "memory" && authStateStore !== "pg") {
    throw new Error("AUTH_STATE_STORE must be one of: memory, pg");
  }
  if (authStateStore === "pg" && !databaseUrl) {
    throw new Error("DATABASE_URL is required when AUTH_STATE_STORE=pg");
  }
  if (authStateStore === "memory" && isProduction) {
    throw new Error("AUTH_STATE_STORE=memory is not allowed in production");
  }

  const ttl = int(env.ACCESS_TOKEN_TTL_SECONDS, MAX_ACCESS_TOKEN_TTL_SECONDS);
  if (ttl <= 0 || ttl > MAX_ACCESS_TOKEN_TTL_SECONDS) {
    throw new Error(
      `ACCESS_TOKEN_TTL_SECONDS must be within 1..${MAX_ACCESS_TOKEN_TTL_SECONDS}; ` +
        `a larger TTL silently raises the worst-case logout residual`,
    );
  }

  const defaultPersona = env.DEFAULT_PERSONA?.trim();
  if (defaultPersona) {
    throw new Error(
      "DEFAULT_PERSONA must stay empty: school decision 2026-11-20 is that users choose " +
        "their persona after login, with no default",
    );
  }

  const dingtalkEnabled = bool(env.DINGTALK_ENABLED, false);
  const dingtalkClientId = env.DINGTALK_CLIENT_ID?.trim() ?? "";
  const dingtalkClientSecret = env.DINGTALK_CLIENT_SECRET?.trim() ?? "";
  const dingtalkCorpId = env.DINGTALK_CORP_ID?.trim() ?? "";
  const dingtalkRedirectUrl = env.DINGTALK_REDIRECT_URL?.trim() ?? "";
  if (
    dingtalkEnabled &&
    (!dingtalkClientId || !dingtalkClientSecret || !dingtalkCorpId || !dingtalkRedirectUrl)
  ) {
    throw new Error(
      "DINGTALK_CLIENT_ID, DINGTALK_CLIENT_SECRET, DINGTALK_CORP_ID and " +
        "DINGTALK_REDIRECT_URL are required when DINGTALK_ENABLED=true",
    );
  }

  return {
    tenantId: env.TENANT_ID ?? DEMO_TENANT_ID,
    databaseUrl,
    databaseRole: env.DATABASE_ROLE ?? "sasu_app",
    authStateStore,
    phonePepper: pepper || "dev-only-pepper-not-for-production",
    accessTokenTtlSeconds: ttl,
    keycloakIssuer,
    keycloakAudience,
    keycloakJwksUrl,
    keycloakAdminBaseUrl,
    keycloakAdminClientId: env.KEYCLOAK_ADMIN_CLIENT_ID ?? "sasu-broker-admin",
    keycloakAdminClientSecret: env.KEYCLOAK_ADMIN_CLIENT_SECRET ?? "",
    keycloakLoginUrl,
    internalApiToken,
    claimTtlDays: int(env.CLAIM_TTL_DAYS, 30),
    smsEnabled: bool(env.SMS_ENABLED, false),
    wechatEnabled: bool(env.WECHAT_ENABLED, false),
    dingtalkEnabled,
    dingtalkCorpId,
    dingtalkClientId,
    dingtalkClientSecret,
    dingtalkRedirectUrl,
    dingtalkApiBaseUrl: env.DINGTALK_API_BASE_URL?.trim() || "https://api.dingtalk.com",
    personaSwitchEnabled: bool(env.FEATURE_PERSONA_SWITCH, true),
    parentPortalEnabled: bool(env.FEATURE_PARENT_PORTAL, true),
    defaultPersona: null,
    maxFailedPerPhone: int(env.MAX_FAILED_PER_PHONE, 5),
    phoneWindowSeconds: int(env.PHONE_WINDOW_SECONDS, 15 * 60),
    maxFailedPerIp: int(env.MAX_FAILED_PER_IP, 20),
    ipWindowSeconds: int(env.IP_WINDOW_SECONDS, 60 * 60),
  };
}
