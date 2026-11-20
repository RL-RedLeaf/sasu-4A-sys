import type { AuthStateStore } from "../types.ts";

/**
 * 单机测试/开发实现。生产必须使用 PgAuthStateStore；本实现不迁移。
 */
export class MemoryAuthStateStore implements AuthStateStore {
  private readonly states = new Map<string, number>();
  private readonly authCodes = new Set<string>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async create(input: { state: string; expiresAtMs: number }): Promise<void> {
    this.evictExpired();
    this.states.set(input.state, input.expiresAtMs);
  }

  async consume(input: { state: string }): Promise<boolean> {
    const expiresAt = this.states.get(input.state);
    if (expiresAt === undefined) return false;
    this.states.delete(input.state);
    return expiresAt > this.now();
  }

  async markAuthCodeUsed(input: { authCode: string }): Promise<boolean> {
    if (this.authCodes.has(input.authCode)) return false;
    this.authCodes.add(input.authCode);
    return true;
  }

  private evictExpired(): void {
    for (const [state, expiresAt] of this.states) {
      if (expiresAt <= this.now()) this.states.delete(state);
    }
  }
}
