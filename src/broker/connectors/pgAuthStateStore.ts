import { createHash } from "node:crypto";
import type { Database, Transactional } from "../../store/db.ts";
import type { AuthStateStore } from "./types.ts";

/**
 * PostgreSQL 版 auth state / authCode 存储，可在多实例部署中使用。
 *
 * 访问不带 tenant_id：state 哈希是不可猜测的一次性令牌，不能伪造租户；
 * 事务通过专用作用位显式开启内部访问，避免把租户 RLS 降级为全租户放行。
 */
export class PgAuthStateStore implements AuthStateStore {
  private readonly deps: {
    db: Database;
    sourceSystem: string;
    appRole?: string;
    now?: () => number;
    authCodeTtlSeconds?: number;
  };

  constructor(deps: {
    db: Database;
    sourceSystem: string;
    appRole?: string;
    now?: () => number;
    authCodeTtlSeconds?: number;
  }) {
    this.deps = deps;
  }

  async create(input: { state: string; expiresAtMs: number }): Promise<void> {
    await this.run(async (tx) => {
      await tx.query(
        `insert into auth_state
           (source_system, state_hash, payload, expires_at, used_at)
         values ($1, $2, '{"kind":"state"}'::jsonb, $3::timestamptz, null)
         on conflict (source_system, state_hash) do nothing`,
        [
          this.deps.sourceSystem,
          this.hash(`state:${input.state}`),
          new Date(input.expiresAtMs),
        ],
      );
    });
  }

  async consume(input: { state: string }): Promise<boolean> {
    return this.run(async (tx) => {
      const rows = await tx.query<{ consumed: boolean }>(
        `update auth_state
            set used_at = now()
          where source_system = $1
            and state_hash = $2
            and used_at is null
            and expires_at > $3::timestamptz
            and payload->>'kind' = 'state'
          returning true as consumed`,
        [this.deps.sourceSystem, this.hash(`state:${input.state}`), new Date(this.now())],
      );
      return rows.length === 1;
    });
  }

  async markAuthCodeUsed(input: { authCode: string }): Promise<boolean> {
    return this.run(async (tx) => {
      const updateRows = await tx.query(
        `update auth_state
            set used_at = now()
          where source_system = $1
            and state_hash = $2
            and payload->>'kind' = 'auth_code'`,
        [
          this.deps.sourceSystem,
          this.hash(`authCode:${input.authCode}`),
        ],
      );
      if (updateRows.length === 1) return false;

      const insertRows = await tx.query<{ first_use: boolean }>(
        `insert into auth_state
           (source_system, state_hash, payload, expires_at, used_at)
         values ($1, $2, '{"kind":"auth_code"}'::jsonb, $3::timestamptz, now())
         on conflict (source_system, state_hash) do nothing
         returning true as first_use`,
        [
          this.deps.sourceSystem,
          this.hash(`authCode:${input.authCode}`),
          new Date(
            this.now() + (this.deps.authCodeTtlSeconds ?? 300) * 1000,
          ),
        ],
      );
      return insertRows.length === 1;
    });
  }

  private async run<T>(work: (tx: Transactional) => Promise<T>): Promise<T> {
    return this.deps.db.transaction(async (tx) => {
      await tx.query("select set_config('app.auth_state', 'internal', true)");
      await tx.query(`set local role ${this.appRole()}`);
      return work(tx);
    });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private hash(value: string): string {
    return createHash("sha256").update(value).digest("hex");
  }

  private appRole(): string {
    const role = this.deps.appRole ?? "sasu_app";
    if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(role)) {
      throw new Error(`unsafe role name: ${role}`);
    }
    return `"${role}"`;
  }
}
