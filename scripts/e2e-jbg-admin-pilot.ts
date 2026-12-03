/**
 * sasu-jbg-admin-pilot（第 3 个试点 spike）真实联调：
 * PGlite broker(18080) + Keycloak 26.0.7(8092) + jbg spike(3003)，教师密码登录 + 3 轮动作 A T_res。
 *
 * 矩阵：未登录 302 → authorize(PKCE S256) → 登录显示 sub/role → 未映射 403 →
 * 3 ×（登录 → 动作 A 踢人 → BC logout 删会话 T_res ≤5s）→ L1 前端登出。
 *
 * Run: KEYCLOAK_HOME=<私有发行包> node --import tsx scripts/e2e-jbg-admin-pilot.ts
 */
import { execSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { harness } from "../tests/helpers.ts";
import { PEPPER, TENANT_A } from "../tests/support/fixtures.ts";
import { buildApp } from "../src/http/appFactory.ts";
import { LoginTicketService } from "../src/service/loginTicketService.ts";
import { uuidv7 } from "../src/domain/uuidv7.ts";
import { hashPhone } from "../src/domain/phone.ts";
import { hashPassword } from "../src/domain/password.ts";

const BROKER_PORT = 18080;
const KEYCLOAK_PORT = Number.parseInt(process.env.E2E_KEYCLOAK_PORT ?? "8092", 10);
const JBG_PORT = 3003;
const BROKER_URL = `http://127.0.0.1:${BROKER_PORT}`;
const KEYCLOAK_URL = `http://127.0.0.1:${KEYCLOAK_PORT}`;
const JBG_URL = `http://127.0.0.1:${JBG_PORT}`;
const REALM = "sasu";
const JBG_CLIENT_ID = "sasu-jbg-admin";
const INTERNAL_TOKEN = "test-internal-token-0123456789abcdef";
const BROKER_ADMIN_SECRET = "e2e-broker-admin-secret-0123456789abcdef";
const JBG_PILOT_SECRET = "e2e-jbg-pilot-secret-0123456789abcdef";
const PASSWORD = "Passw0rd!";
const TEACHER_PHONE = "13800000061";
const ADMIN_PHONE = "13800000062";
const JBG_HOME = process.env.JBG_PILOT_HOME?.trim() || "D:\\GYH\\coding\\git\\sasu-jbg-admin-pilot";
const KICK_ROUNDS = 3;

const results: Array<{ name: string; expected: string; actual: string; pass: boolean }> = [];

function record(name: string, expected: string, actual: string, pass: boolean): void {
  results.push({ name, expected, actual, pass });
  console.log(`${pass ? "PASS" : "FAIL"} | ${name} | ${actual}`);
}

function locateKeycloak(): string {
  const fromEnv = process.env.KEYCLOAK_HOME?.trim();
  if (fromEnv) {
    if (!existsSync(join(fromEnv, "bin", "kc.bat"))) {
      throw new Error(`KEYCLOAK_HOME does not contain bin/kc.bat: ${fromEnv}`);
    }
    return fromEnv;
  }
  const fallback = "D:\\GYH\\tools\\keycloak-26.0.7-private\\keycloak-26.0.7";
  if (existsSync(join(fallback, "bin", "kc.bat"))) return fallback;
  throw new Error("Keycloak 26.0.7 not found. Set KEYCLOAK_HOME.");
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
  if (fromEnv && existsSync(join(fromEnv, "bin", "java.exe"))) return fromEnv;
  const fallback = "C:\\Users\\guyuh\\AppData\\Roaming\\.minecraft\\runtime\\java-runtime-gamma-snapshot";
  if (existsSync(join(fallback, "bin", "java.exe"))) return fallback;
  throw new Error("JDK 17 not found.");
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
    return {
      cookie: [...this.values.entries()].map(([name, value]) => `${name}=${value}`).join("; "),
    };
  }
}

async function get(url: string, jar: CookieJar): Promise<Response> {
  return fetch(url, { redirect: "manual", headers: jar.header() }).then((r) => {
    jar.capture(r);
    return r;
  });
}

async function postForm(url: string, form: Record<string, string>, jar: CookieJar): Promise<Response> {
  return fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: { ...jar.header(), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  }).then((r) => {
    jar.capture(r);
    return r;
  });
}

function formAction(html: string): string | null {
  const m = html.match(/<form[^>]*action="([^"]+)"/i);
  return m ? m[1]!.replaceAll("&amp;", "&") : null;
}

function runOnce(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<{ code: number; output: string }> {
  return new Promise((resolveP) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout?.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr?.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.once("close", (code) => resolveP({ code: code ?? 1, output: out }));
  });
}

interface ProcessHandle {
  stop: () => Promise<void>;
}

function startProcess(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; logFile: string }): ProcessHandle {
  let text = "";
  const append = (c: Buffer) => {
    text += c.toString("utf8");
    if (text.length > 4_000_000) text = text.slice(-2_000_000);
  };
  const child = spawn(command, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  child.on("exit", () => {
    try {
      writeFileSync(options.logFile, text, "utf8");
    } catch {
      // diagnostics only
    }
  });
  return {
    async stop() {
      if (child.exitCode !== null) return;
      child.kill();
      await sleep(3_000);
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

function killByPort(port: number): void {
  try {
    const out = execSync(`netstat -ano | findstr ":${port}.*LISTENING"`, { stdio: ["ignore", "pipe", "ignore"] }).toString();
    const pid = out.trim().split(/\r?\n/)[0]?.trim().split(/\s+/).pop();
    if (pid && /^\d+$/.test(pid)) execSync(`taskkill /F /PID ${pid}`, { stdio: "ignore" });
  } catch {
    // nothing listening
  }
}

async function seedPerson(h: Awaited<ReturnType<typeof harness>>, phone: string): Promise<string> {
  const raw = await h.raw.raw();
  const personId = uuidv7();
  const personaId = uuidv7();
  await raw.query(
    `insert into person (person_id, tenant_id, phone_hash, phone_masked, phone_verified_at) values ($1, $2, $3, $4, now())`,
    [personId, TENANT_A, hashPhone(phone, PEPPER), `138****${phone.slice(-4)}`],
  );
  await raw.query(`insert into persona (persona_id, person_id, tenant_id, type) values ($1, $2, $3, 'staff')`, [personaId, personId, TENANT_A]);
  await raw.query(`insert into credential (person_id, tenant_id, password_hash) values ($1, $2, $3)`, [personId, TENANT_A, await hashPassword(PASSWORD)]);
  return personId;
}

async function jbgLogin(phone: string, password: string, jar: CookieJar): Promise<{ status: number; body: string }> {
  const start = await get(`${JBG_URL}/login`, jar);
  const authorizeUrl = start.headers.get("location");
  if (start.status !== 302 || !authorizeUrl) return { status: start.status, body: "" };
  const page = await get(authorizeUrl, jar);
  if (page.status !== 200) return { status: page.status, body: await page.text() };
  const action = formAction(await page.text());
  if (!action) throw new Error("keycloak login form action missing");
  const login = await postForm(action, { username: phone, password, credentialId: "" }, jar);
  let location = login.headers.get("location");
  let terminal: Response | null = null;
  for (let i = 0; i < 8 && location; i += 1) {
    const next = await get(location, jar);
    const loc = next.headers.get("location");
    const nextAbs = loc && /^https?:\/\//i.test(loc) ? loc : loc ? new URL(loc, location).toString() : null;
    if (next.status !== 302 || !nextAbs) {
      // 终态页（200 个人页 / 403 未映射 / 400 回调无效）
      terminal = next;
      break;
    }
    location = nextAbs;
  }
  return { status: terminal?.status ?? 0, body: terminal ? await terminal.text() : "" };
}

async function keycloakKickAllSessions(personId: string): Promise<void> {
  const tokenResponse = await fetch(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: "sasu-broker-admin",
      client_secret: BROKER_ADMIN_SECRET,
    }),
  });
  if (!tokenResponse.ok) throw new Error(`admin token failed: ${tokenResponse.status}`);
  const { access_token } = (await tokenResponse.json()) as { access_token: string };
  const q = await fetch(
    `${KEYCLOAK_URL}/admin/realms/${REALM}/users?username=${encodeURIComponent(personId)}&exact=true`,
    { headers: { authorization: `Bearer ${access_token}` } },
  );
  const users = (await q.json()) as Array<{ id: string }>;
  if (!users.length) throw new Error(`federated user not found for ${personId}`);
  const r = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/users/${users[0]!.id}/logout`, {
    method: "POST",
    headers: { authorization: `Bearer ${access_token}` },
  });
  if (!r.ok) throw new Error(`admin logout failed: ${r.status}`);
}

async function jbgHealth(): Promise<{ sessions: number; jtis: number }> {
  const r = await fetch(`${JBG_URL}/health`);
  return (await r.json()) as { sessions: number; jtis: number };
}

async function main(): Promise<void> {
  const keycloakSource = locateKeycloak();
  const jdk = javaHome();
  const root = mkdtempSync(join(tmpdir(), "sasu-jbg-e2e-"));
  const keycloakHome = join(root, "keycloak");
  let keycloakProcess: ProcessHandle | null = null;
  let jbgProcess: ProcessHandle | null = null;
  let h: Awaited<ReturnType<typeof harness>> | null = null;
  let app: ReturnType<typeof buildApp> | null = null;

  try {
    console.log(`E2E temp root: ${root}`);
    if (!existsSync(join(JBG_HOME, "src", "server.ts"))) {
      throw new Error(`jbg pilot home not found: ${JBG_HOME} (set JBG_PILOT_HOME)`);
    }
    cpSync(keycloakSource, keycloakHome, { recursive: true });
    cpSync(resolve("keycloak-spi/build/libs/sasu-keycloak-spi-0.1.0.jar"), join(keycloakHome, "providers", "sasu-keycloak-spi-0.1.0.jar"));
    rmSync(join(keycloakHome, "data"), { recursive: true, force: true });

    h = await harness({
      keycloakIssuer: `${KEYCLOAK_URL}/realms/${REALM}`,
      internalApiToken: INTERNAL_TOKEN,
      dingtalkEnabled: false,
    });
    const teacherPerson = await seedPerson(h, TEACHER_PHONE);
    const adminPerson = await seedPerson(h, ADMIN_PHONE);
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

    const kcEnv: NodeJS.ProcessEnv = {
      ...process.env,
      JAVA_HOME: jdk,
      SASU_BROKER_URL: BROKER_URL,
      SASU_INTERNAL_API_TOKEN: INTERNAL_TOKEN,
      SASU_BROKER_ADMIN_CLIENT_SECRET: BROKER_ADMIN_SECRET,
      SASU_TASK_SYSTEM_ORIGIN: "http://127.0.0.1:3000",
      SASU_TASK_SYSTEM_CLIENT_SECRET: "unused-in-this-script",
      PILOT_ORIGIN: "http://127.0.0.1:3001",
      SASU_PILOT_DEMO_CLIENT_SECRET: "unused-in-this-script",
      JBG_PILOT_ORIGIN: JBG_URL,
      SASU_JBG_PILOT_CLIENT_SECRET: JBG_PILOT_SECRET,
      SASU_SITE_ADMIN_CLIENT_SECRET: "unused-in-this-script",
    };
    const kcBat = join(keycloakHome, "bin", "kc.bat");

    const build = await runOnce("cmd.exe", ["/d", "/c", kcBat, "build"], { cwd: keycloakHome, env: kcEnv });
    writeFileSync(join(root, "keycloak-build.log"), build.output, "utf8");
    if (build.code !== 0) throw new Error(`Keycloak build failed: ${build.output.slice(-2000)}`);

    const renderedRealm = join(root, "sasu-realm.rendered.json");
    writeFileSync(renderedRealm, renderRealm(resolve("keycloak/realm/sasu-realm.json"), kcEnv), "utf8");
    const imported = await runOnce("cmd.exe", ["/d", "/c", kcBat, "import", "--file", renderedRealm, "--optimized"], {
      cwd: keycloakHome,
      env: kcEnv,
    });
    writeFileSync(join(root, "keycloak-import.log"), imported.output, "utf8");
    if (imported.code !== 0) throw new Error(`Keycloak import failed: ${imported.output.slice(-2000)}`);

    killByPort(KEYCLOAK_PORT);
    keycloakProcess = startProcess(
      "cmd.exe",
      ["/d", "/c", kcBat, "start-dev", `--http-port=${KEYCLOAK_PORT}`, "--hostname-strict=false", "--log=file", `--log-file=${join(root, "keycloak-server.log")}`],
      { cwd: keycloakHome, env: { ...kcEnv, KC_LOG_LEVEL: "org.keycloak.protocol:DEBUG" }, logFile: join(root, "keycloak.log") },
    );
    await waitFor(`${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration`, 180_000);

    killByPort(JBG_PORT);
    jbgProcess = startProcess("node", ["--import", "tsx", "src/server.ts"], {
      cwd: JBG_HOME,
      env: {
        ...process.env,
        JBG_PORT: String(JBG_PORT),
        JBG_ISSUER: `${KEYCLOAK_URL}/realms/${REALM}`,
        JBG_CLIENT_ID: JBG_CLIENT_ID,
        JBG_CLIENT_SECRET: JBG_PILOT_SECRET,
        JBG_ORIGIN: JBG_URL,
        // 写死测试映射：teacher → TEACHER；admin 故意不映射（验证未映射拒绝）
        JBG_ROLE_MAP: JSON.stringify({ [teacherPerson]: "TEACHER" }),
      },
      logFile: join(root, "jbg-pilot.log"),
    });
    await waitFor(`${JBG_URL}/health`, 30_000);

    // ---------- 1) 未登录 302 ----------
    {
      const jar = new CookieJar();
      const home = await get(`${JBG_URL}/`, jar);
      record("未登录访问任务页", "302 /login", `${home.status} ${home.headers.get("location") ?? ""}`, home.status === 302 && home.headers.get("location") === "/login");
    }

    // ---------- 2) authorize 含 PKCE S256 ----------
    {
      const jar = new CookieJar();
      const start = await get(`${JBG_URL}/login`, jar);
      const url = new URL(start.headers.get("location") ?? "http://invalid/");
      record(
        "authorize 含 PKCE S256 + state + nonce",
        "S256；三参数齐全",
        `method=${url.searchParams.get("code_challenge_method")} challenge=${(url.searchParams.get("code_challenge") ?? "").length}ch state=${Boolean(url.searchParams.get("state"))} nonce=${Boolean(url.searchParams.get("nonce"))}`,
        url.searchParams.get("code_challenge_method") === "S256" && (url.searchParams.get("code_challenge") ?? "").length === 43 && Boolean(url.searchParams.get("state")) && Boolean(url.searchParams.get("nonce")),
      );
    }

    // ---------- 3) 教师登录：sub/role ----------
    {
      const jar = new CookieJar();
      const login = await jbgLogin(TEACHER_PHONE, PASSWORD, jar);
      const ok = login.status === 200 && login.body.includes(teacherPerson) && login.body.includes("TEACHER");
      record("教师密码登录 → 任务页显示 sub/role", "200；sub=person_id；role=TEACHER（写死映射）", `status=${login.status} sub=${login.body.includes(teacherPerson)} role=${login.body.includes("TEACHER")}`, ok);
    }

    // ---------- 4) 未映射 sub → 403 ----------
    {
      const jar = new CookieJar();
      const login = await jbgLogin(ADMIN_PHONE, PASSWORD, jar);
      record("未映射 sub 登录 → 403 拒绝", "403 未映射", `status=${login.status} body=${login.body.includes("未映射") ? "含未映射" : "不含"}`, login.status === 403 && login.body.includes("未映射"));
    }

    // ---------- 5) 3 × 登录 → 动作 A → T_res ----------
    for (let round = 1; round <= KICK_ROUNDS; round += 1) {
      const jar = new CookieJar();
      const login = await jbgLogin(TEACHER_PHONE, PASSWORD, jar);
      if (login.status !== 200) throw new Error(`round ${round}: login ${login.status}`);
      const healthBefore = await jbgHealth();
      const t0 = Date.now();
      await keycloakKickAllSessions(teacherPerson);
      let tRes = -1;
      for (let i = 0; i < 240; i += 1) {
        const probe = await get(`${JBG_URL}/`, jar);
        if (probe.status === 302 && probe.headers.get("location") === "/login") {
          tRes = (Date.now() - t0) / 1000;
          break;
        }
        await sleep(500);
      }
      const healthAfter = await jbgHealth();
      record(
        `动作 A 踢人 T_res（第 ${round} 轮）`,
        "≤5 秒；jtis 增加",
        `T_res=${tRes < 0 ? ">120s" : `${tRes.toFixed(2)}s`} sessions ${healthBefore.sessions}→${healthAfter.sessions} jtis ${healthBefore.jtis}→${healthAfter.jtis}`,
        tRes >= 0 && tRes <= 5 && healthAfter.jtis > healthBefore.jtis,
      );
    }

    // ---------- 6) L1 前端登出 ----------
    {
      const jar = new CookieJar();
      const login = await jbgLogin(TEACHER_PHONE, PASSWORD, jar);
      if (login.status !== 200) throw new Error(`L1: login ${login.status}`);
      const before = await jbgHealth();
      const logout = await get(`${JBG_URL}/logout`, jar);
      const location = logout.headers.get("location") ?? "";
      const after = await jbgHealth();
      record(
        "L1 前端登出：清本地会话 + 跳 end_session",
        "302 end_session；id_token_hint；本地会话数-1；no-store",
        `${logout.status} ${location.split("?")[0]} hint=${location.includes("id_token_hint=")} sessions ${before.sessions}→${after.sessions} cc=${logout.headers.get("cache-control")}`,
        logout.status === 302 && location.includes("/protocol/openid-connect/logout") && location.includes("id_token_hint=") && logout.headers.get("cache-control") === "no-store" && after.sessions === before.sessions - 1,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.stack : error);
    process.exitCode = 1;
  } finally {
    await app?.close().catch(() => undefined);
    await jbgProcess?.stop().catch(() => undefined);
    await keycloakProcess?.stop().catch(() => undefined);
    // startProcess 只杀 cmd 包装；java/node 孙进程会孤儿化并持有 stdio 管道，
    // 导致 node 进程不退出——按端口清掉自己启动的实例。
    killByPort(KEYCLOAK_PORT);
    killByPort(JBG_PORT);
    if (h) await (await h.raw.raw()).close().catch(() => undefined);
    console.log(`E2E artifacts: ${root}`);
  }

  console.log("\n| 用例 | 期望 | 实际 | 结论 |");
  console.log("|---|---|---|---|");
  let failed = 0;
  for (const r of results) {
    if (!r.pass) failed += 1;
    console.log(`| ${r.name} | ${r.expected.replaceAll("|", "\\|")} | ${r.actual.replaceAll("|", "\\|")} | ${r.pass ? "PASS" : "FAIL"} |`);
  }
  console.log(`\nE2E: ${results.length - failed}/${results.length} passed`);
  if (failed > 0) process.exitCode = 1;
}

void main();
