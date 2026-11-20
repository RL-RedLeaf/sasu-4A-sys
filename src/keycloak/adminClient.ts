import { AppError } from "../domain/errors.ts";

export interface KeycloakSessionAdmin {
  /** 动作 B：只终止一个 Keycloak 会话。 */
  terminateSession(personId: string, sid: string): Promise<void>;
  /** 动作 A：终止该 person 的全部 Keycloak 会话。 */
  terminateAllSessions(personId: string): Promise<void>;
  /** 动作 C：全局 Sign out all active sessions（不撤销已签发 token）。 */
  terminateAllRealmSessions(): Promise<void>;
}

type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Pick<Response, "ok" | "status" | "text">>;

interface TokenCache {
  value: string;
  expiresAt: number;
}

/**
 * Keycloak Admin REST API 的最小客户端。
 *
 * 会话终止只能由 Keycloak 做；broker 不再维护 token_revocation 或
 * 自建 session 的 ended_at 来假装撤销。这里只负责把管理动作送达 Keycloak，
 * 失败必须显式报错，不能把“本地标记完成”当成登出成功。
 */
export class KeycloakAdminClient implements KeycloakSessionAdmin {
  private readonly adminBaseUrl: string;
  private readonly tokenUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private tokenCache: TokenCache | null = null;
  private readonly userIdCache = new Map<string, string>();

  constructor(options: {
    adminBaseUrl: string;
    tokenUrl: string;
    clientId: string;
    clientSecret: string;
    fetchImpl?: FetchLike;
    now?: () => number;
  }) {
    this.adminBaseUrl = options.adminBaseUrl.replace(/\/+$/, "");
    this.tokenUrl = options.tokenUrl;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async terminateSession(personId: string, sid: string): Promise<void> {
    await this.request(
      "DELETE",
      `${this.adminBaseUrl}/sessions/${encodeURIComponent(sid)}`,
    );
  }

  async terminateAllSessions(personId: string): Promise<void> {
    const keycloakUserId = await this.resolveUserId(personId);
    await this.request(
      "POST",
      `${this.adminBaseUrl}/users/${keycloakPathId(keycloakUserId)}/logout`,
    );
  }

  async terminateAllRealmSessions(): Promise<void> {
    await this.request("POST", `${this.adminBaseUrl}/logout-all`);
  }

  /**
   * Token 的 sub 永远是 person_id，但 Keycloak Admin API 的路径参数是
   * Keycloak 用户 id。Federated Storage 场景下两者可能不同，因此这里
   * 通过 exact username 查一次 Keycloak 用户，并缓存映射。
   */
  private async resolveUserId(personId: string): Promise<string> {
    const cached = this.userIdCache.get(personId);
    if (cached) return cached;

    const token = await this.adminToken();
    const url =
      `${this.adminBaseUrl}/users?username=${encodeURIComponent(personId)}&exact=true`;
    const response = await this.fetchImpl(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      throw new AppError("KEYCLOAK_USER_LOOKUP_FAILED", 502, "认证中心用户查询失败");
    }
    const users = JSON.parse(await response.text()) as Array<{ id?: unknown }>;
    const id = users[0]?.id;
    if (typeof id !== "string") {
      throw new AppError("KEYCLOAK_USER_NOT_FOUND", 404, "认证中心用户不存在");
    }
    this.userIdCache.set(personId, id);
    return id;
  }

  private async request(method: "DELETE" | "POST", url: string): Promise<void> {
    const token = await this.adminToken();
    const response = await this.fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok && response.status !== 204) {
      throw new AppError("KEYCLOAK_LOGOUT_FAILED", 502, "认证中心登出失败，请稍后重试");
    }
  }

  private async adminToken(): Promise<string> {
    const now = this.now();
    if (this.tokenCache && this.tokenCache.expiresAt > now + 5_000) {
      return this.tokenCache.value;
    }
    if (!this.clientId || !this.clientSecret) {
      throw new AppError("KEYCLOAK_ADMIN_NOT_CONFIGURED", 503, "认证中心管理凭据未配置");
    }

    const response = await this.fetchImpl(this.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }).toString(),
    });
    if (!response.ok) {
      throw new AppError("KEYCLOAK_ADMIN_UNAVAILABLE", 502, "认证中心暂时不可用");
    }
    const body = JSON.parse(await response.text()) as {
      access_token?: unknown;
      expires_in?: unknown;
    };
    if (typeof body.access_token !== "string" || typeof body.expires_in !== "number") {
      throw new AppError("KEYCLOAK_ADMIN_BAD_RESPONSE", 502, "认证中心返回异常");
    }
    this.tokenCache = {
      value: body.access_token,
      expiresAt: now + body.expires_in * 1000,
    };
    return body.access_token;
  }
}

/**
 * Keycloak federated users use ids such as "f:<component>:<external-id>".
 * The colon is part of the id, not a path separator. The Admin API resolves
 * the raw colon form; encoding it as %3A causes a 404 on session endpoints.
 */
function keycloakPathId(id: string): string {
  return encodeURIComponent(id).replaceAll("%3A", ":");
}
