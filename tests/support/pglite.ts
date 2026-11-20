import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database, Transactional } from "../../src/store/db.ts";

const migrationsDir = fileURLToPath(new URL("../../migrations", import.meta.url));

/** 生产用 pg.Pool，测试用真实 Postgres 语义的 PGlite：RLS / SET ROLE / 触发器都一致。 */
export class PGliteDatabase implements Database {
  private readonly db: PGlite;

  private constructor(db: PGlite) {
    this.db = db;
  }

  static async create(): Promise<PGliteDatabase> {
    const db = await PGlite.create({ debug: 0 });
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
      await db.exec(readFileSync(join(migrationsDir, file), "utf8"));
    }
    return new PGliteDatabase(db);
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.db.query<T>(sql, params);
    return result.rows;
  }

  async transaction<T>(work: (tx: Transactional) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const wrapped: Transactional = {
        async query<R>(sql: string, params: unknown[] = []): Promise<R[]> {
          const result = await tx.query<R>(sql, params);
          return result.rows;
        },
      };
      return work(wrapped);
    });
  }

  async raw(): Promise<PGlite> {
    return this.db;
  }
}
