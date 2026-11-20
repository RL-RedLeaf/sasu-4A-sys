import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "./errors.ts";

const CHINA_MOBILE = /^1[3-9]\d{9}$/;

/**
 * 归一为 11 位大陆手机号。脱敏串（含 *）、空串、带区号写法一律拒绝，
 * 因为它们一旦入库就会污染唯一索引（AC-07）。
 */
export function normalizePhone(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "") throw new AppError("INVALID_PHONE", 400, "手机号格式不正确");
  if (trimmed.includes("*")) {
    throw new AppError("MASKED_PHONE_REJECTED", 400, "手机号格式不正确");
  }

  let digits = trimmed.replace(/[\s-]/g, "");
  if (digits.startsWith("+86")) digits = digits.slice(3);
  else if (digits.startsWith("0086")) digits = digits.slice(4);
  else if (digits.startsWith("86") && digits.length === 13) digits = digits.slice(2);

  if (!CHINA_MOBILE.test(digits)) {
    throw new AppError("INVALID_PHONE", 400, "手机号格式不正确");
  }
  return digits;
}

/** 只用于查号，不参与身份判定；HMAC 防止离线彩虹表反推。 */
export function hashPhone(normalized: string, pepper: string): string {
  return createHmac("sha256", pepper).update(`phone:${normalized}`).digest("hex");
}

export function maskPhone(normalized: string): string {
  return `${normalized.slice(0, 3)}****${normalized.slice(-4)}`;
}

/** 审计里比较两个 hash 是否相同，用定长时间避免侧信道。 */
export function equalHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
