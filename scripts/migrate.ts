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

/**
 * 迁移里的 sasu_app 口令是占位值，必须在这里覆盖成真实口令。
 * 生产环境缺少 SASU_APP_DB_PASSWORD 时直接失败——宁可迁移不通过，
 * 也不要让应用角色带着一个写死在仓库里的口令上线。
 */
const appRolePassword = process.env.SASU_APP_DB_PASSWORD?.trim() ?? "";
if (appRolePassword) {
  if (appRolePassword.length < 16) {
    throw new Error("SASU_APP_DB_PASSWORD must be at least 16 characters");
  }
  // DDL 不支持参数占位符，用 PostgreSQL 自己的 quote_literal 转义，避免手工拼接。
  const quoted = await db.query<{ literal: string }>(
    "select quote_literal($1) as literal",
    [appRolePassword],
  );
  const literal = quoted[0]?.literal;
  if (!literal) throw new Error("failed to quote SASU_APP_DB_PASSWORD");
  await db.query(`alter role sasu_app password ${literal}`);
  console.log("rotated password for role sasu_app");
} else if (process.env.NODE_ENV === "production") {
  throw new Error(
    "SASU_APP_DB_PASSWORD is required in production: " +
      "the sasu_app role would otherwise keep the placeholder password from migrations/0003",
  );
} else {
  console.warn(
    "WARN  SASU_APP_DB_PASSWORD is not set; role sasu_app keeps the placeholder password " +
      "(development only — never deploy this to production)",
  );
}

await db.close();
console.log("migrations done");
