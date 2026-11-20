import { AsyncLocalStorage } from "node:async_hooks";
import { uuidv7 } from "../domain/uuidv7.ts";

/**
 * 最小 SQL 执行抽象。生产用 pg.Pool，测试用 PGlite 适配，两者共用同一份
 * 事务语义：BEGIN → set_config('app.tenant_id', …, true) → SET LOCAL ROLE。
 */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Transactional extends Queryable {}

export interface Database extends Queryable {
  transaction<T>(work: (tx: Transactional) => Promise<T>): Promise<T>;
}

export type TenantScope = { tenantId: string };

const tenantContext = new AsyncLocalStorage<TenantScope>();
const transactionContext = new AsyncLocalStorage<Transactional>();

export function currentTenant(): TenantScope {
  const scope = tenantContext.getStore();
  if (!scope) {
    throw new Error(
      "no tenant scope: every query must run inside withTenant(); " +
        "this is a programming error, not a user error",
    );
  }
  return scope;
}

/**
 * 所有数据库访问的唯一入口。tenant_id 不是可选参数，避免"忘记加 where"。
 * 嵌套调用复用外层事务，不会各开一个新事务。
 */
export function withTenant<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
  return tenantContext.run({ tenantId }, work);
}

export class GuardedDatabase implements Queryable {
  private readonly inner: Database;
  private readonly appRole: string;

  constructor(inner: Database, appRole: string) {
    this.inner = inner;
    this.appRole = appRole;
  }

  async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    // 事务句柄必须按异步上下文隔离：若挂在实例字段上，并发请求会共用同一个
    // 事务连接，等于把别人的租户上下文借给自己用。
    const tx = transactionContext.getStore();
    if (tx) return tx.query<T>(sql, params);
    // 事务外只允许读，且仍强制租户 + 角色
    return this.transaction((inner) => inner.query<T>(sql, params));
  }

  transaction<T>(work: (tx: Transactional) => Promise<T>): Promise<T> {
    const existing = transactionContext.getStore();
    if (existing) return work(existing);
    const { tenantId } = currentTenant();
    return this.inner.transaction(async (tx) => {
      await tx.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      await tx.query("set local role " + quoteRole(this.appRole));
      return transactionContext.run(tx, () => work(tx));
    });
  }
}

function quoteRole(role: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(role)) throw new Error(`unsafe role name: ${role}`);
  return `"${role}"`;
}

/** 生成主键。禁止用业务字段推导。 */
export const newId = (): string => uuidv7();
