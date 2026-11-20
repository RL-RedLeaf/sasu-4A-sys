import pg from "pg";
import type { Database, Queryable, Transactional } from "./db.ts";

type PgQueryable = pg.Pool | pg.PoolClient;

function wrap(target: PgQueryable): Queryable {
  return {
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const result = await target.query(sql, params);
      return result.rows as T[];
    },
  };
}

export class PgDatabase implements Database {
  private readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 10 });
    this.pool.on("error", (error) => {
      console.error(JSON.stringify({ level: "error", msg: "pg pool error", error: error.message }));
    });
  }

  query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return wrap(this.pool).query<T>(sql, params);
  }

  async transaction<T>(work: (tx: Transactional) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await work(wrap(client));
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
