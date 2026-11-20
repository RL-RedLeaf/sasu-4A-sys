export interface RateLimitPolicy {
  max: number;
  windowSeconds: number;
}

/**
 * 登录失败计数。默认内存实现够单机用；多实例接入时换 Redis 实现，
 * 接口保持不变（state / 限流都放 Redis，见 AGENTS.md）。
 */
export class RateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  isBlocked(key: string, policy: RateLimitPolicy): boolean {
    return this.hits(key, policy).length >= policy.max;
  }

  recordFailure(key: string, policy: RateLimitPolicy): void {
    const hits = this.hits(key, policy);
    hits.push(this.now());
    this.buckets.set(key, hits);
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  private hits(key: string, policy: RateLimitPolicy): number[] {
    const cutoff = this.now() - policy.windowSeconds * 1000;
    const fresh = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    this.buckets.set(key, fresh);
    return fresh;
  }
}
