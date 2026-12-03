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

/**
 * 派生登录名的分隔符。
 *
 * 只能用 `.`：`-` 会被 normalizePhone 当分隔符删掉（`138-0000-0001` 与
 * `13800000001` 归一成同一值，后缀丢失），`#` 在 URL 里是 fragment 会被截断。
 */
export const LOGIN_SLOT_SEPARATOR = ".";

export interface NormalizedLogin {
  /** 11 位手机号（家长本人或学生本人）。 */
  phone: string;
  /** 派生序号；null 表示纯手机号登录名。 */
  slot: number | null;
  /** 落库与哈希用的规范化登录名，如 `13800000001` 或 `13800000001.1`。 */
  key: string;
}

/**
 * 解析登录名：`13800000001` 或 `13800000001.1`。
 *
 * 与 normalizePhone 分开是因为后者只收纯手机号——学生用派生登录名时，
 * 直接喂给 normalizePhone 会因末尾的 `.1` 被拒。
 */
export function normalizeLogin(input: string): NormalizedLogin {
  const trimmed = input.trim();
  if (trimmed === "") throw new AppError("INVALID_PHONE", 400, "手机号格式不正确");

  const dot = trimmed.lastIndexOf(LOGIN_SLOT_SEPARATOR);
  let phonePart = trimmed;
  let slot: number | null = null;

  if (dot > 0) {
    const suffix = trimmed.slice(dot + 1);
    // 只接受 1–99 的两位以内序号；`.100`、`.1a` 之类原样留给 normalizePhone 拒绝
    if (/^\d{1,2}$/.test(suffix)) {
      const value = Number(suffix);
      if (value >= 1 && value <= 99) {
        slot = value;
        phonePart = trimmed.slice(0, dot);
      }
    }
  }

  const phone = normalizePhone(phonePart);
  return { phone, slot, key: slot === null ? phone : `${phone}${LOGIN_SLOT_SEPARATOR}${slot}` };
}

/** 登录名的哈希口径与手机号完全一致（`phone:` 前缀），存量数据零迁移。 */
export function hashLogin(key: string, pepper: string): string {
  return hashPhone(key, pepper);
}

export function maskPhone(normalized: string): string {
  return `${normalized.slice(0, 3)}****${normalized.slice(-4)}`;
}

/**
 * 登录名脱敏：纯手机号 `138****0001`，派生名 `138****0001.1`。
 *
 * 不能直接对 `13800000001.1` 调 maskPhone——`slice(-4)` 会取到 `01.1`，
 * 得到 `138****01.1`，既暴露了序号位置又丢了号码尾号。
 */
export function maskLogin(key: string): string {
  const dot = key.lastIndexOf(LOGIN_SLOT_SEPARATOR);
  if (dot > 0) {
    return `${maskPhone(key.slice(0, dot))}${key.slice(dot)}`;
  }
  return maskPhone(key);
}

/** 审计里比较两个 hash 是否相同，用定长时间避免侧信道。 */
export function equalHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
