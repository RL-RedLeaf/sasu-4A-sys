/**
 * 站点"管理员踢出该用户全部会话"真实联调（PRD AUTH-09 / Phase 1 BC 缓解）。
 *
 * 场景：同一教师 4 个 SSO 会话 → 管理员在站点调 POST /admin/users/:id/revoke-sessions
 * → 站点逐 sid 调 Keycloak 动作 B（DELETE /admin/realms/sasu/sessions/{sid}）
 *   + 事务内本地撤销全部 sso_sessions + tokenVersion+1 + 审计。
 *
 * 背景（Keycloak联调记录 §2.6）：动作 A 在多会话时 backchannel 只投 1/4（dev/H2 与
 * prod/MySQL 均复现），动作 B 逐 sid 4/4 可靠——站点踢人不走动作 A。
 *
 * 拓扑（脚本外部）：站点 API 3002（sasu_bc 库，含 SASU_SSO_ADMIN_* 三元组）；
 * 本脚本内起 PGlite broker 18080 + 临时 Keycloak 8092（dev/H2，全新导入）。
 *
 * Run: KEYCLOAK_HOME=<私有发行包> E2E_SITE_URL=http://127.0.0.1:3002 node --import tsx scripts/e2e-site-session-kick.ts
 */
import { execSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pjoin, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { harness } from "../tests/helpers.ts";
import { PEPPER, TENANT_A } from "../tests/support/fixtures.ts";
import { buildApp } from "../src/http/appFactory.ts";
import { LoginTicketService } from "../src/service/loginTicketService.ts";
import { uuidv7 } from "../src/domain/uuidv7.ts";
import { hashPhone } from "../src/domain/phone.ts";
import { hashPassword } from "../src/domain/password.ts";

const KEYCLOAK_PORT = Number.parseInt(process.env.E2E_KEYCLOAK_PORT ?? "8092", 10);
const KEYCLOAK_URL = `http://127.0.0.1:${KEYCLOAK_PORT}`;
const BROKER_PORT = 18080;
const BROKER_URL = `http://127.0.0.1:${BROKER_PORT}`;
const SITE_URL = process.env.E2E_SITE_URL?.trim() || "http://127.0.0.1:3002";
const REALM = "sasu";
const CLIENT_ID = "sasu-task-system";
const REDIRECT_URI = `${SITE_URL}/api/v1/auth/sso/callback`;
const INTERNAL_TOKEN = "test-internal-token-0123456789abcdef";
const BROKER_ADMIN_SECRET = "e2e-broker-admin-secret-0123456789abcdef";
const TASK_SYSTEM_SECRET = "e2e-task-system-secret-not-used";
/** 站点 Admin client secret（与站点 3002 的 SASU_SSO_ADMIN_CLIENT_SECRET 与 realm 渲染一致） */
const SITE_ADMIN_SECRET = process.env.E2E_SITE_ADMIN_SECRET?.trim() || "e2e-site-admin-secret-0123456789abcdef";
const PASSWORD = "Passw0rd!";
const TEACHER_PHONE = "13800000051";
const ADMIN_PHONE = "13800000052";
const MYSQL_EXE = "D:\\GYH\\tools\\mysql8\\mysql-8.0.45-winx64\\bin\\mysql.exe";

const rows: { name: string; expected: string; actual: string; pass: boolean }[] = [];
function record(name: string, expected: string, actual: string, pass: boolean): void {
  rows.push({ name, expected, actual, pass });
  console.log(`  [${pass ? "PASS" : "FAIL"}] ${name} — 期望: ${expected}；实际: ${actual}`);
}

function mysqlQuery(sql: string): Promise<string> {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(MYSQL_EXE, ["-h", "127.0.0.1", "-u", "root", "-N", "-B", "-e", sql], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout?.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr?.on("data", (c: Buffer) => (err += c.toString("utf8")));
    child.once("close", (code) =>
      code === 0 ? resolveP(out.trim()) : rejectP(new Error(`mysql ${code}: ${err.slice(-300)}`)),
    );
  });
}

class CookieJar {
  private readonly values = new Map<string, string>();
  capture(response: Response): void {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";", 1)[0] ?? "";
      const index = pair.indexOf("=");
      if (index > 0) this.values.set(pair.slice(0, index), pair.slice(index + 1));
    }
  }
  header(): Record<string, string> {
    if (this.values.size === 0) return {};
    return { cookie: [...this.values.entries()].map(([n, v]) => `${n}=${v}`).join("; ") };
  }
}

async function get(url: string, jar: CookieJar): Promise<Response> {
  return fetch(url, { redirect: "manual", headers: jar.header() }).then((r) => {
    jar.capture(r);
    return r;
  });
}

async function postJson(url: string, body: unknown, jar: CookieJar): Promise<Response> {
  return fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: { ...jar.header(), "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => {
    jar.capture(r);
    return r;
  });
}

function formAction(html: string): string | null {
  const m = html.match(/<form[^>]*action="([^"]+)"/i);
  return m ? m[1]!.replaceAll("&amp;", "&") : null;
}

async function followToCode(response: Response, jar: CookieJar): Promise<{ code: string | null; state: string | null }> {
  let location = response.headers.get("location");
  for (let i = 0; i < 6; i += 1) {
    if (location?.startsWith(REDIRECT_URI)) {
      const url = new URL(location);
      return { code: url.searchParams.get("code"), state: url.searchParams.get("state") };
    }
    if (!location) return { code: null, state: null };
    const next = await get(location, jar);
    location = next.headers.get("location");
  }
  return { code: null, state: null };
}

async function waitFor(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {
      // not listening yet
    }
    await sleep(400);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function javaPidOnPort(port: number): number | null {
  try {
    const out = execSync(`netstat -ano | findstr ":${port}.*LISTENING"`, {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString();
    const line = out.trim().split(/\r?\n/)[0];
    const pid = line?.trim().split(/\s+/).pop();
    return pid && /^\d+$/.test(pid) ? Number.parseInt(pid, 10) : null;
  } catch {
    return null;
  }
}

function renderRealm(source: string, env: NodeJS.ProcessEnv): string {
  let text = readFileSync(source, "utf8");
  const replacements: Record<string, string | undefined> = {
    "${SASU_BROKER_URL}": env.SASU_BROKER_URL,
    "${SASU_INTERNAL_API_TOKEN}": env.SASU_INTERNAL_API_TOKEN,
    "${SASU_BROKER_ADMIN_CLIENT_SECRET}": env.SASU_BROKER_ADMIN_CLIENT_SECRET,
    "${SASU_TASK_SYSTEM_ORIGIN}": env.SASU_TASK_SYSTEM_ORIGIN,
    "${SASU_TASK_SYSTEM_CLIENT_SECRET}": env.SASU_TASK_SYSTEM_CLIENT_SECRET,
    "${PILOT_ORIGIN}": env.PILOT_ORIGIN,
    "${SASU_PILOT_DEMO_CLIENT_SECRET}": env.SASU_PILOT_DEMO_CLIENT_SECRET,
    "${JBG_PILOT_ORIGIN}": env.JBG_PILOT_ORIGIN,
    "${SASU_JBG_PILOT_CLIENT_SECRET}": env.SASU_JBG_PILOT_CLIENT_SECRET,
    "${SASU_SITE_ADMIN_CLIENT_SECRET}": env.SASU_SITE_ADMIN_CLIENT_SECRET,
  };
  for (const [placeholder, value] of Object.entries(replacements)) {
    if (!value) throw new Error(`missing realm placeholder value: ${placeholder}`);
    text = text.replaceAll(placeholder, value);
  }
  return text;
}

function javaHome(): string {
  const fromEnv = process.env.JAVA_HOME?.trim();
  if (fromEnv && existsSync(pjoin(fromEnv, "bin", "java.exe"))) return fromEnv;
  const fallback = "C:\\Users\\guyuh\\AppData\\Roaming\\.minecraft\\runtime\\java-runtime-gamma-snapshot";
  if (existsSync(pjoin(fallback, "bin", "java.exe"))) return fallback;
  throw new Error("JDK 17 not found.");
}

function locateKeycloak(): string {
  const fromEnv = process.env.KEYCLOAK_HOME?.trim();
  const candidates = fromEnv
    ? [fromEnv]
    : ["D:\\GYH\\tools\\keycloak-26.0.7-private\\keycloak-26.0.7"];
  for (const c of candidates) {
    if (existsSync(pjoin(c, "bin", "kc.bat"))) return c;
  }
  throw new Error("KEYCLOAK_HOME（私有发行包，含 bin/kc.bat）必填");
}

async function siteSsoLogin(phone: string, password: string, jar: CookieJar): Promise<void> {
  const start = await get(`${SITE_URL}/api/v1/auth/sso/start`, jar);
  if (start.status !== 302) throw new Error(`sso/start ${start.status}`);
  const authorizeUrl = start.headers.get("location")!;
  const page = await get(authorizeUrl, jar);
  if (page.status !== 200) throw new Error(`authorize ${page.status}`);
  const action = formAction(await page.text());
  if (!action) throw new Error("login form action missing");
  const login = await fetch(action, {
    method: "POST",
    redirect: "manual",
    headers: { ...jar.header(), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: phone, password, credentialId: "" }),
  }).then((r) => {
    jar.capture(r);
    return r;
  });
  const { code, state } = await followToCode(login, jar);
  if (!code || !state) throw new Error("no code/state after login");
  const callback = await get(
    `${SITE_URL}/api/v1/auth/sso/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    jar,
  );
  if (callback.status !== 302) throw new Error(`callback ${callback.status}`);
}

async function siteMe(jar: CookieJar): Promise<number> {
  const r = await fetch(`${SITE_URL}/api/v1/auth/me`, { headers: jar.header() });
  return r.status;
}

async function keycloakAdminToken(): Promise<string> {
  const r = await fetch(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: "sasu-broker-admin",
      client_secret: BROKER_ADMIN_SECRET,
    }),
  });
  if (!r.ok) throw new Error(`admin token failed: ${r.status}`);
  return ((await r.json()) as { access_token: string }).access_token;
}

async function keycloakDeleteSession(sid: string): Promise<number> {
  const token = await keycloakAdminToken();
  const r = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/sessions/${encodeURIComponent(sid)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  return r.status;
}

async function main(): Promise<void> {
  const kcSource = locateKeycloak();
  const jdk = javaHome();
  const root = pjoin(tmpdir(), `sasu-site-kick-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  const keycloakHome = pjoin(root, "keycloak");
  let h: Awaited<ReturnType<typeof harness>> | null = null;
  let app: ReturnType<typeof buildApp> | null = null;
  let kcChild: ChildProcess | null = null;

  try {
    console.log(`kick E2E root: ${root}`);
    cpSync(kcSource, keycloakHome, { recursive: true });
    cpSync(resolve("keycloak-spi/build/libs/sasu-keycloak-spi-0.1.0.jar"), pjoin(keycloakHome, "providers", "sasu-keycloak-spi-0.1.0.jar"));
    rmSync(pjoin(keycloakHome, "data"), { recursive: true, force: true });

    // 守卫：8092 必须空闲（否则会连到别人的实例）
    if (javaPidOnPort(KEYCLOAK_PORT)) {
      throw new Error(`端口 ${KEYCLOAK_PORT} 已被占用：先清掉遗留 java 或换 E2E_KEYCLOAK_PORT`);
    }

    h = await harness({
      keycloakIssuer: `${KEYCLOAK_URL}/realms/${REALM}`,
      internalApiToken: INTERNAL_TOKEN,
      dingtalkEnabled: false,
    });
    const raw = await h.raw.raw();
    const teacherPerson = uuidv7();
    const adminPerson = uuidv7();
    for (const [personId, phone] of [[teacherPerson, TEACHER_PHONE], [adminPerson, ADMIN_PHONE]] as const) {
      const personaId = uuidv7();
      await raw.query(
        `insert into person (person_id, tenant_id, phone_hash, phone_masked, phone_verified_at) values ($1, $2, $3, $4, now())`,
        [personId, TENANT_A, hashPhone(phone, PEPPER), `138****${phone.slice(-4)}`],
      );
      await raw.query(`insert into persona (persona_id, person_id, tenant_id, type) values ($1, $2, $3, 'staff')`, [personaId, personId, TENANT_A]);
      await raw.query(`insert into credential (person_id, tenant_id, password_hash) values ($1, $2, $3)`, [personId, TENANT_A, await hashPassword(PASSWORD)]);
    }
    const loginTickets = new LoginTicketService({
      db: h.guarded,
      rawDb: h.raw,
      config: h.config,
      databaseRole: h.config.databaseRole,
    });
    app = buildApp({
      config: h.config,
      directory: h.directory,
      logout: h.logout,
      loginTickets,
      claimBatches: h.claimBatches,
      phoneChanges: h.phoneChanges,
      studentLogins: h.studentLogins,
      verifier: h.verifier,
      db: h.guarded,
    });
    await app.listen({ host: "127.0.0.1", port: BROKER_PORT });
    await waitFor(`${BROKER_URL}/me`, 10_000);

    // 站点引导名单：教师 TEACHER + 管理员 ADMIN
    await new Promise<void>((resolveP, rejectP) => {
      const child = spawn(MYSQL_EXE, [
        "-h", "127.0.0.1", "-u", "root", "-e",
        `INSERT INTO sasu_bc.sso_access (person_id, role, status, note) VALUES ('${teacherPerson}', 'TEACHER', 'ACTIVE', 'kick-e2e'); ` +
          `INSERT INTO sasu_bc.sso_access (person_id, role, status, note) VALUES ('${adminPerson}', 'ADMIN', 'ACTIVE', 'kick-e2e');`,
      ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      child.stderr?.on("data", (c: Buffer) => console.error(c.toString("utf8")));
      child.once("close", (code) => (code === 0 ? resolveP() : rejectP(new Error(`sso_access seed ${code}`))));
    });

    const kcEnv: NodeJS.ProcessEnv = {
      ...process.env,
      JAVA_HOME: jdk,
      SASU_BROKER_URL: BROKER_URL,
      SASU_INTERNAL_API_TOKEN: INTERNAL_TOKEN,
      SASU_BROKER_ADMIN_CLIENT_SECRET: BROKER_ADMIN_SECRET,
      SASU_TASK_SYSTEM_ORIGIN: SITE_URL,
      SASU_TASK_SYSTEM_CLIENT_SECRET: TASK_SYSTEM_SECRET,
      PILOT_ORIGIN: "http://127.0.0.1:3001",
      SASU_PILOT_DEMO_CLIENT_SECRET: "unused-in-this-script",
      JBG_PILOT_ORIGIN: "http://127.0.0.1:3003",
      SASU_JBG_PILOT_CLIENT_SECRET: "unused-in-this-script",
      SASU_SITE_ADMIN_CLIENT_SECRET: SITE_ADMIN_SECRET,
    };
    const kcBat = pjoin(keycloakHome, "bin", "kc.bat");

    const build = await new Promise<{ code: number; output: string }>((resolveP) => {
      const child = spawn("cmd.exe", ["/d", "/c", kcBat, "build"], {
        cwd: keycloakHome,
        env: kcEnv,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout?.on("data", (c: Buffer) => (out += c.toString("utf8")));
      child.stderr?.on("data", (c: Buffer) => (out += c.toString("utf8")));
      child.once("close", (code) => resolveP({ code: code ?? 1, output: out }));
    });
    if (build.code !== 0) throw new Error(`kc build failed: ${build.output.slice(-2000)}`);

    const renderedRealmPath = pjoin(root, "sasu-realm.rendered.json");
    writeFileSync(renderedRealmPath, renderRealm(resolve("keycloak/realm/sasu-realm.json"), kcEnv), "utf8");
    mkdirSync(pjoin(keycloakHome, "data", "import"), { recursive: true });
    cpSync(renderedRealmPath, pjoin(keycloakHome, "data", "import", "sasu-realm.json"));
    kcChild = spawn("cmd.exe", [
      "/d", "/c", kcBat, "start-dev", `--http-port=${KEYCLOAK_PORT}`, "--hostname-strict=false",
      "--import-realm", "--log=file", `--log-file=${pjoin(root, "kc.log")}`,
    ], { cwd: keycloakHome, env: { ...kcEnv, KC_LOG_LEVEL: "org.keycloak.protocol:DEBUG" }, windowsHide: true, stdio: ["ignore", "ignore", "ignore"] });
    await waitFor(`${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration`, 300_000);

    await waitFor(`${SITE_URL}/api/v1/auth/sso/status`, 20_000);

    // ---------- 场景 1：教师 4 个 SSO 会话 + 管理员 1 个 ----------
    const teacherJars: CookieJar[] = [];
    for (let i = 0; i < 4; i += 1) {
      const jar = new CookieJar();
      await siteSsoLogin(TEACHER_PHONE, PASSWORD, jar);
      const me = await siteMe(jar);
      if (me !== 200) throw new Error(`teacher session ${i}: me=${me}`);
      teacherJars.push(jar);
    }
    const teacherUserId = await mysqlQuery(
      `SELECT id FROM sasu_bc.users WHERE sasu_person_id='${teacherPerson}' LIMIT 1`,
    );
    const activeCount = await mysqlQuery(
      `SELECT COUNT(*) FROM sasu_bc.sso_sessions WHERE user_id=${teacherUserId} AND revoked_at IS NULL`,
    );
    record(
      "教师 4 次 SSO 登录 → 4 个 active 会话",
      "4",
      activeCount,
      activeCount === "4",
    );

    const adminJar = new CookieJar();
    await siteSsoLogin(ADMIN_PHONE, PASSWORD, adminJar);
    const adminMe = await siteMe(adminJar);
    record(
      "管理员 SSO 登录（sso_access ADMIN）",
      "200",
      String(adminMe),
      adminMe === 200,
    );

    // ---------- 场景 2 前置：非 ADMIN 403（教师会话仍活，验证 Roles 拦截而非会话失效） ----------
    const teacherKick = await postJson(
      `${SITE_URL}/api/v1/admin/users/${teacherUserId}/revoke-sessions`,
      { reason: "should-be-forbidden" },
      teacherJars[0]!,
    );
    record(
      "教师（非 ADMIN）调 kick → 403",
      "403",
      String(teacherKick.status),
      teacherKick.status === 403,
    );

    // ---------- 场景 2：站点 kick（逐 sid 动作 B） ----------
    const t0 = Date.now();
    const kick = await postJson(`${SITE_URL}/api/v1/admin/users/${teacherUserId}/revoke-sessions`, { reason: "kick-e2e 全会话撤销" }, adminJar);
    const kickBody = (await kick.json()) as {
      code?: number;
      data?: { revoked: number; failed: number; partial: boolean; tResSeconds: number };
      message?: string;
    };
    const noStore = kick.headers.get("cache-control") ?? "";
    record(
      "kick 响应 revoked=4 failed=0 partial=false",
      "revoked=4/failed=0/partial=false",
      JSON.stringify(kickBody.data ?? kickBody),
      kickBody.data?.revoked === 4 && kickBody.data?.failed === 0 && kickBody.data?.partial === false,
    );
    record(
      "kick 响应 Cache-Control: no-store",
      "no-store",
      noStore,
      noStore.includes("no-store"),
    );
    record(
      "kick tResSeconds ≤ 5",
      "≤5",
      String(kickBody.data?.tResSeconds ?? -1),
      typeof kickBody.data?.tResSeconds === "number" && kickBody.data.tResSeconds <= 5,
    );

    // ---------- 场景 3：教师 4 jar 全部 401 ----------
    const meStatuses: number[] = [];
    for (const jar of teacherJars) meStatuses.push(await siteMe(jar));
    record(
      "教师 4 个会话下一次请求全部 401",
      "[401,401,401,401]",
      JSON.stringify(meStatuses),
      meStatuses.length === 4 && meStatuses.every((s) => s === 401),
    );

    // ---------- 场景 4：DB 侧核验 ----------
    const revokedCount = await mysqlQuery(
      `SELECT COUNT(*) FROM sasu_bc.sso_sessions WHERE user_id=${teacherUserId} AND revoked_at IS NOT NULL`,
    );
    const tokenVersion = await mysqlQuery(
      `SELECT token_version FROM sasu_bc.users WHERE id=${teacherUserId}`,
    );
    const jtiCount = await mysqlQuery(
      `SELECT COUNT(*) FROM sasu_bc.sso_logout_jtis WHERE created_at > FROM_UNIXTIME(${Math.floor(t0 / 1000)})`,
    );
    record(
      "sso_sessions 全部撤销",
      "≥4",
      revokedCount,
      Number.parseInt(revokedCount, 10) >= 4,
    );
    record(
      "users.token_version +1",
      "1",
      tokenVersion,
      tokenVersion === "1",
    );
    record(
      "Keycloak 动作 B 逐 sid BC 回执（sso_logout_jtis）≥4",
      "≥4",
      jtiCount,
      Number.parseInt(jtiCount, 10) >= 4,
    );
    const auditCount = await mysqlQuery(
      `SELECT COUNT(*) FROM sasu_bc.audit_logs WHERE action='USER_REVOKE_SESSIONS' AND target_id=${teacherUserId}`,
    );
    const auditAfter = await mysqlQuery(
      `SELECT SUBSTRING(\`after\`,1,140) FROM sasu_bc.audit_logs WHERE action='USER_REVOKE_SESSIONS' AND target_id=${teacherUserId} ORDER BY id DESC LIMIT 1`,
    );
    const auditRow = `${auditCount}/${auditAfter}`;
    record(
      "审计 USER_REVOKE_SESSIONS 落账（含脱敏 sids）",
      "1 行；after 含 revoked=4 与 8 位脱敏 sid",
      auditRow.slice(0, 140),
      auditRow.startsWith("1/") && /"revoked":\s*4/.test(auditRow) && /"failed":\s*0/.test(auditRow) && /"sids"/.test(auditRow),
    );

    // ---------- 场景 6：KC 侧 404 = 会话已消失，按成功计（not-found） ----------
    // 伪 sid 带 run 级时间戳：sso_sessions.sid 唯一，跨轮重跑不能撞键
    const fakeSid = `kick404test${Date.now()}${"0".repeat(90)}`.slice(0, 128);
    await new Promise<void>((resolveP, rejectP) => {
      const child = spawn(MYSQL_EXE, [
        "-h", "127.0.0.1", "-u", "root", "-e",
        `INSERT INTO sasu_bc.sso_sessions (sid, user_id, created_at, expires_at, last_seen_at) VALUES ('${fakeSid}', ${teacherUserId}, NOW(3), DATE_ADD(NOW(3), INTERVAL 30 MINUTE), NOW(3));`,
      ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      child.once("close", (code) => (code === 0 ? resolveP() : rejectP(new Error(`fake sid insert ${code}`))));
    });
    const kick2 = await postJson(`${SITE_URL}/api/v1/admin/users/${teacherUserId}/revoke-sessions`, { reason: "kick-e2e 404 语义" }, adminJar);
    const kick2Body = (await kick2.json()) as { data?: { revoked: number; failed: number; partial: boolean } };
    record(
      "伪 sid（KC 404）→ not-found 计成功：revoked=1 failed=0",
      "revoked=1/failed=0/partial=false",
      JSON.stringify(kick2Body.data ?? kick2Body),
      kick2Body.data?.revoked === 1 && kick2Body.data?.failed === 0 && kick2Body.data?.partial === false,
    );

    // ---------- 场景 7：Keycloak 侧动作 B 直调仍可靠（对照） ----------
    const freshJar = new CookieJar();
    await siteSsoLogin(TEACHER_PHONE, PASSWORD, freshJar);
    const freshSid = (
      await mysqlQuery(`SELECT sid FROM sasu_bc.sso_sessions WHERE revoked_at IS NULL ORDER BY id DESC LIMIT 1`)
    ).split("\t")[0]!;
    const tB = Date.now();
    const delStatus = await keycloakDeleteSession(freshSid);
    let tResB = -1;
    for (let i = 0; i < 130_000 / 250; i += 1) {
      if ((await siteMe(freshJar)) === 401) {
        tResB = (Date.now() - tB) / 1000;
        break;
      }
      await sleep(250);
    }
    record(
      "对照：Keycloak 直调动作 B 单会话（BC 到达、站点 401）",
      "204 + T_res≤5",
      `${delStatus} + ${tResB < 0 ? ">130" : tResB.toFixed(2)}s`,
      (delStatus === 204 || delStatus === 404) && tResB >= 0 && tResB <= 5,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.stack : error);
    process.exitCode = 1;
  } finally {
    const pid = javaPidOnPort(KEYCLOAK_PORT);
    if (pid) execSync(`taskkill /F /PID ${pid}`, { stdio: "ignore" });
    if (kcChild) kcChild.kill();
    await app?.close().catch(() => undefined);
    if (h) await (await h.raw.raw()).close().catch(() => undefined);
    console.log(`artifacts: ${root}`);
  }

  console.log("\n| 用例 | 期望 | 实际 | 判定 |");
  console.log("|---|---|---|---|");
  for (const r of rows) console.log(`| ${r.name} | ${r.expected} | ${r.actual} | ${r.pass ? "PASS" : "FAIL"} |`);
  const pass = rows.filter((r) => r.pass).length;
  console.log(`\nsite-session-kick: ${pass}/${rows.length} PASS`);
}

void main();
