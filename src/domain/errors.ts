export class AppError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly publicMessage: string;

  constructor(code: string, httpStatus: number, publicMessage: string) {
    super(`${code}: ${publicMessage}`);
    this.name = "AppError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.publicMessage = publicMessage;
  }
}

export const forbidden = (code = "FORBIDDEN_RESOURCE"): AppError =>
  new AppError(code, 403, "无权访问该资源");

export const unauthenticated = (code = "UNAUTHENTICATED"): AppError =>
  new AppError(code, 401, "登录状态无效，请重新登录");
