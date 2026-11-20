import { randomBytes, createHash } from "node:crypto";
import { AppError, unauthenticated } from "../../../domain/errors.ts";
import type { AuthStateStore, IdentityResolver } from "../types.ts";

export interface DingtalkScanServiceConfig {
  clientId: string;
  clientSecret: string;
  corpId: string;
  redirectUrl: string;
  stateTtlSeconds: number;
}

interface DingtalkUserAccessTokenResponse {
  corpId?: string;
  accessToken: string;
  unionId?: string;
  openId?: string;
}

interface DingtalkMeResponse {
  unionId?: string;
  openId?: string;
  corpId?: string;
}

export interface DingtalkFetch {
  json<T>(url: string, init?: RequestInit & { json?: unknown; token?: string }): Promise<T>;
}

/**
 * 钉钉扫码 connector。这里只完成来源身份握手与解析，不创建会话；
 * 会话仍由 Keycloak 26.x 创建和终止。
 */
export class DingtalkScanService {
  private readonly deps: {
      config: DingtalkScanServiceConfig;
      fetch: DingtalkFetch;
      stateStore: AuthStateStore;
      resolver: IdentityResolver;
      now?: () => number;
  };

  constructor(deps: {
    config: DingtalkScanServiceConfig;
    fetch: DingtalkFetch;
    stateStore: AuthStateStore;
    resolver: IdentityResolver;
    now?: () => number;
  }) {
    this.deps = deps;
  }

  async buildAuthorizationUrl(): Promise<{ authorizationUrl: string }> {
    const state = randomBytes(32).toString("base64url");
    const expiresAtMs = (this.deps.now?.() ?? Date.now()) + this.deps.config.stateTtlSeconds * 1000;
    await this.deps.stateStore.create({ state, expiresAtMs });
    const url = new URL("https://login.dingtalk.com/oauth2/auth");
    url.searchParams.set("client_id", this.deps.config.clientId);
    url.searchParams.set("redirect_uri", this.deps.config.redirectUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "openid corpid");
    url.searchParams.set("state", state);
    url.searchParams.set("prompt", "consent");
    return { authorizationUrl: url.toString() };
  }

  async complete(input: {
    authCode: string;
    state: string;
    meta: { sourceIp: string | null; userAgent: string | null };
  }): Promise<{ personId: string }> {
    const stateKnown = await this.deps.stateStore.consume({ state: input.state });
    if (!stateKnown) throw unauthenticated("INVALID_OAUTH_STATE");
    const codeKnown = await this.deps.stateStore.markAuthCodeUsed({ authCode: input.authCode });
    if (!codeKnown) throw unauthenticated("AUTH_CODE_REPLAY");

    const token = await this.deps.fetch.json<DingtalkUserAccessTokenResponse>(
      "https://api.dingtalk.com/v1.0/oauth2/userAccessToken",
      {
        method: "POST",
        json: {
          clientId: this.deps.config.clientId,
          clientSecret: this.deps.config.clientSecret,
          code: input.authCode,
          grantType: "authorization_code",
        },
      },
    );
    if (!this.isConfiguredCorpId(token.corpId)) {
      throw new AppError("DINGTALK_CORP_MISMATCH", 403, "钉钉组织不匹配");
    }
    if (!token.unionId) throw unauthenticated("DINGTALK_IDENTITY_MISSING");

    const person = await this.deps.resolver.resolve({
      sourceSystem: "dingtalk",
      idType: "union_id",
      externalScope: this.appScope(),
      externalId: token.unionId,
      meta: input.meta,
    });
    if (!person) throw unauthenticated("DINGTALK_IDENTITY_NOT_BOUND");
    return person;
  }

  private isConfiguredCorpId(corpId: string | undefined): boolean {
    return corpId === this.deps.config.corpId;
  }

  private appScope(): string {
    return createHash("sha256").update(this.deps.config.clientId).digest("hex");
  }

}
