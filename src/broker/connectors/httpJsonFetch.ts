import { AppError } from "../../domain/errors.ts";

interface ErrorBody {
  code?: number | string;
  message?: string;
}

export class HttpJsonFetch {
  async json<T>(url: string, init?: RequestInit & { json?: unknown }): Promise<T> {
    const headers = new Headers(init?.headers);
    if (init?.json !== undefined) headers.set("content-type", "application/json");
    const response = await fetch(url, {
      ...init,
      headers,
      body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
    });
    if (!response.ok) {
      let body: ErrorBody = {};
      try {
        body = (await response.json()) as ErrorBody;
      } catch {
        // 钉钉错误体不一定为 JSON；不得把 token / secret 写入日志。
      }
      throw new AppError(
        "EXTERNAL_SOURCE_ERROR",
        response.status >= 500 ? 502 : 502,
        "身份源暂时不可用，请改用密码登录",
      );
    }
    return (await response.json()) as T;
  }
}
