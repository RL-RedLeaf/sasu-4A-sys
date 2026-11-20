import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";
import { AppError } from "./errors.ts";

export function assertPasswordPolicy(password: string): void {
  if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw new AppError(
      "WEAK_PASSWORD",
      400,
      "密码至少 8 位，且必须同时包含字母和数字",
    );
  }
  if (password.length > 128) {
    throw new AppError("PASSWORD_TOO_LONG", 400, "密码过长");
  }
}

export function hashPassword(password: string): Promise<string> {
  return argonHash(password, { algorithm: 2 /* Argon2id */ });
}

export function verifyPassword(storedHash: string, password: string): Promise<boolean> {
  return argonVerify(storedHash, password).catch(() => false);
}
