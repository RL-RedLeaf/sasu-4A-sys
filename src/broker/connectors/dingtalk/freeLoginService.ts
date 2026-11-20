import { unauthenticated } from "../../../domain/errors.ts";
import type { IdentityResolver } from "../types.ts";

export interface DingtalkFreeLoginServiceConfig {
  corpId: string;
  appToken: { getAccessToken(): Promise<string> };
  fetch: {
    json<T>(url: string, init?: RequestInit & { token?: string }): Promise<T>;
  };
}

interface DingtalkUserInfoResponse {
  result?: { userid?: string; unionid?: string };
}

/** 工作台端内免登。connector 只解析身份，不创建会话或签发 token。 */
export class DingtalkFreeLoginService {
  private readonly deps: {
      config: DingtalkFreeLoginServiceConfig;
      resolver: IdentityResolver;
  };

  constructor(deps: {
    config: DingtalkFreeLoginServiceConfig;
    resolver: IdentityResolver;
  }) {
    this.deps = deps;
  }

  async complete(input: {
    authCode: string;
    meta: { sourceIp: string | null; userAgent: string | null };
  }): Promise<{ personId: string }> {
    if (!input.authCode) throw unauthenticated("AUTH_CODE_REQUIRED");
    const appToken = await this.deps.config.appToken.getAccessToken();
    const response = await this.deps.config.fetch.json<DingtalkUserInfoResponse>(
      "https://oapi.dingtalk.com/topapi/v2/user/getuserinfo?code=" +
        encodeURIComponent(input.authCode),
      { method: "GET", token: appToken },
    );
    const userId = response.result?.userid;
    const unionId = response.result?.unionid;
    if (!userId) throw unauthenticated("DINGTALK_IDENTITY_MISSING");

    const person = await this.deps.resolver.resolve({
      sourceSystem: "dingtalk",
      idType: "user_id",
      externalScope: this.deps.config.corpId,
      externalId: userId,
      meta: input.meta,
    });
    if (!person) throw unauthenticated("DINGTALK_IDENTITY_NOT_BOUND");
    return person;
  }
}
