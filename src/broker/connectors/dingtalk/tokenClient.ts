export interface DingtalkFetch {
  json<T>(url: string, init?: RequestInit & { json?: unknown }): Promise<T>;
}

export interface DingtalkAppTokenClientConfig {
  clientId: string;
  clientSecret: string;
  apiBaseUrl: string;
  refreshSkewSeconds?: number;
}

interface DingtalkTokenResponse {
  expireIn: number;
  accessToken: string;
}

/**
 * 应用 token 按 clientId 分桶缓存。token 本身不进日志、不进返回值；
 * 到期前 5 分钟刷新，避免每请求向钉钉换 token。
 */
export class DingtalkAppTokenClient {
  private readonly buckets = new Map<string, { token: string; expiresAtMs: number }>();
  private readonly now: () => number;
  private readonly deps: DingtalkAppTokenClientConfig & {
    fetch: DingtalkFetch;
    now?: () => number;
  };

  constructor(deps: DingtalkAppTokenClientConfig & {
    fetch: DingtalkFetch;
    now?: () => number;
  }) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  async getAccessToken(): Promise<string> {
    const cached = this.buckets.get(this.deps.clientId);
    const skewSeconds = this.deps.refreshSkewSeconds ?? 300;
    if (cached && cached.expiresAtMs - skewSeconds * 1000 > this.now()) {
      return cached.token;
    }

    const response = await this.deps.fetch.json<DingtalkTokenResponse>(
      `${this.apiUrl}/v1.0/oauth2/accessToken`,
      {
        method: "POST",
        json: {
          appKey: this.deps.clientId,
          appSecret: this.deps.clientSecret,
        },
      },
    );
    this.buckets.set(this.deps.clientId, {
      token: response.accessToken,
      expiresAtMs: this.now() + response.expireIn * 1000,
    });
    return response.accessToken;
  }

  private get apiUrl(): string {
    return this.deps.apiBaseUrl?.replace(/\/+$/, "") ?? "https://api.dingtalk.com";
  }
}
