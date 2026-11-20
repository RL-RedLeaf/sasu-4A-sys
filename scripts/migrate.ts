import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PgDatabase } from "../src/store/pgDatabase.ts";
import { DEMO_TENANT_ID } from "../src/config.ts";

/**
 * 迁移脚本必须以 owner 身份执行（建角色 / RLS / 触发器都需要权限），
 * 而不是应用运行时的 sasu_app 角色。
 */
const connectionString = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!connectionString) throw new Error("MIGRATION_DATABASE_URL (owner) is required");

const dir = join(process.cwd(), "migrations");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const db = new PgDatabase(connectionString);

await db.transaction(async (tx) => {
  await tx.query(`create table if not exists schema_migration (
    filename text primary key,
    applied_at timestamptz not null default now()
  )`);
  const applied = new Set(
    (await tx.query<{ filename: string }>("select filename from schema_migration")).map((r) => r.filename),
  );
  for (const file of files) {
    if (applied.has(file)) {
      console.log(`skip  ${file}`);
      continue;
    }
    await tx.query(readFileSync(join(dir, file), "utf8"));
    await tx.query("insert into schema_migration (filename) values ($1)", [file]);
    console.log(`apply ${file}`);
  }
});

await db.query(
  `insert into tenant (tenant_id, code, name)
   values ($1, $2, $3)
   on conflict (tenant_id) do nothing`,
  [DEMO_TENANT_ID, process.env.TENANT_CODE ?? "sasu", process.env.TENANT_NAME ?? "SASU"],
);

await db.close();
console.log("migrations done");
