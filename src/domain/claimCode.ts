import { randomInt } from "node:crypto";
import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";

/** 去掉 0/O、1/I/L，避免班主任手抄出错。32 个字符。 */
export const CLAIM_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const CLAIM_LENGTH = 8;

export function generateClaimCode(random: (max: number) => number = randomInt): string {
  let raw = "";
  for (let i = 0; i < CLAIM_LENGTH; i += 1) {
    raw += CLAIM_ALPHABET[random(CLAIM_ALPHABET.length)];
  }
  return formatClaimCode(raw);
}

export function formatClaimCode(raw: string): string {
  const normalized = raw.replace(/[\s-]/g, "").toUpperCase();
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

export function normalizeClaimCode(input: string): string {
  return input.replace(/[\s-]/g, "").toUpperCase();
}

export function assertClaimCodeShape(input: string): string {
  const normalized = normalizeClaimCode(input);
  if (normalized.length !== CLAIM_LENGTH) throw new Error("invalid claim code length");
  for (const char of normalized) {
    if (!CLAIM_ALPHABET.includes(char)) throw new Error("invalid claim code character");
  }
  return normalized;
}

/**
 * 库里只存 argon2id 哈希；明文只在导出清单时出现一次。
 * 系统不保存 pepper：换 pepper 等于让所有在途码失效，没必要。
 */
export function hashClaimCode(normalized: string): Promise<string> {
  return argonHash(normalized, { algorithm: 2 /* Argon2id */ });
}

export function verifyClaimCode(normalized: string, storedHash: string): Promise<boolean> {
  return argonVerify(storedHash, normalized).catch(() => false);
}
