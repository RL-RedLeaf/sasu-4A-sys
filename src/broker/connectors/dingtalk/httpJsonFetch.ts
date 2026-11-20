import { AppError } from "../../../domain/errors.ts";

interface ErrorBody {
  code?: number | string;
  message?: string;
}

export class DingtalkHttpJsonFetch {
  async json<T>(
    url: string,
    init?: RequestInit & { token?: string; json?: unknown; signal?: AbortSignal },
  ): Promise<T> {
    const headers = new Headers(init?.headers);
    if (init?.json !== undefined) headers.set("content-type", "application/json");
    if (init?.token) headers.set("x-acs-dingtalk-access-token", init.token);
    const response = await fetch(url, {
      method: init?.method,
      signal: init?.signal,
      headers,
      body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
    });
    if (!response.ok) {
      let body: ErrorBody = {};
      try {
        body = (await response.json()) as ErrorBody;
      } catch {
        // Do not log source credentials or tokens.
      }
      throw new AppError(
        "EXTERNAL_SOURCE_ERROR",
        502,
        "身份源暂时不可用，请改用密码登录",
      );
    }
    return (await response.json()) as T;
  }
}
