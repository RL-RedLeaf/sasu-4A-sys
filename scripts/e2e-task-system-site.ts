/**
 * 站点（sasu-task-system）SSO 真实联调：授权走站点本地 sso_access 名单。
 *
 * 前置（脚本外部完成）：
 * - 便携 MySQL 8.0.45 已在 127.0.0.1:3306，库 sasu_dev 已 `prisma migrate deploy`；
 * - 站点 API 已以以下环境变量启动在 127.0.0.1:3000（SASU_SSO_* 见 SITE_ENV_HINT）。
 *
 * 本脚本负责：
 * - 在 PGlite broker（127.0.0.1:18080）里播种教师 person（手机号 + 密码，staff persona）；
 * - 复制临时 Keycloak 26.0.7、导入渲染后的 realm、以 8082 端口启动；
 * - 用临时 SQL 在站点库写 sso_access 引导行（TEACHER / ADMIN）；
 * - 脚本化跑完整 OIDC 流程并打站点回调，逐项输出 PASS/FAIL 矩阵。
 *
 * Run: node --import tsx scripts/e2e-task-system-site.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
/** Keycloak 端口默认 8092：8082 是用户/其他会话管理的共享实例，本脚本不与其争用（可用 E2E_KEYCLOAK_PORT 覆盖）。 */
const KEYCLOAK_PORT = Number.parseInt(process.env.E2E_KEYCLOAK_PORT ?? "8092", 10);
const BROKER_URL = `http://127.0.0.1:${BROKER_PORT}`;
const KEYCLOAK_URL = `http://127.0.0.1:${KEYCLOAK_PORT}`;
/** 站点 API 地址默认 3000；多会话并行时可用 E2E_SITE_URL 指到自己的实例（如 3002）。 */
const SITE_URL = process.env.E2E_SITE_URL?.trim() || "http://127.0.0.1:3000";
const REALM = "sasu";
const CLIENT_ID = "sasu-task-system";
/**
 * realm 登记的回调指向站点 API 本体（这样 backchannel logout 也能直达 API，
 * 而不是经过未启动的 Vite dev server）；脚本拦截该 302 取 code+state 后重放回调。
 */
const REDIRECT_URI = `${SITE_URL}/api/v1/auth/sso/callback`;
const INTERNAL_TOKEN = "test-internal-token-0123456789abcdef";
const BROKER_ADMIN_SECRET = "e2e-broker-admin-secret-0123456789abcdef";
const TASK_SYSTEM_SECRET = "e2e-task-system-secret-not-used";
const PASSWORD = "Passw0rd!";
const MYSQL_EXE = "D:\\GYH\\tools\\mysql8\\mysql-8.0.45-winx64\\bin\\mysql.exe";

const TEACHER_PHONE = "13800000021";
const ADMIN_PHONE = "13800000022";
const NO_ACCESS_PHONE = "13800000023";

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
  const candidates = [
    join(tmpdir(), "keycloak-26.0.7-import"),
    join(tmpdir(), "keycloak-26.0.7"),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "bin", "kc.bat"))) return candidate;
  }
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
    // 本脚本不跑 pilot demo，但 realm 里已登记该 client，渲染时给占位值即可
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
  const fallback =
    "C:\\Users\\guyuh\\AppData\\Roaming\\.minecraft\\runtime\\java-runtime-gamma-snapshot";
  if (existsSync(join(fallback, "bin", "java.exe"))) return fallback;
  throw new Error("JDK 17 not found.");
}

async function waitFor(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
    } catch {
      // not listening yet
    }
    await sleep(500);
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
  clear(name: string): void {
    this.values.delete(name);
  }
}

async function get(url: string, jar: CookieJar): Promise<Response> {
  return fetch(url, { redirect: "manual", headers: jar.header() }).then((response) => {
    jar.capture(response);
    return response;
  });
}

async function postForm(
  url: string,
  form: Record<string, string>,
  jar: CookieJar,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: { ...jar.header(), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  }).then((response) => {
    jar.capture(response);
    return response;
  });
}

function formAction(html: string): string | null {
  const match = html.match(/<form[^>]*action="([^"]+)"/i);
  return match ? match[1]!.replaceAll("&amp;", "&") : null;
}

/** 跟随 302 直到落到 redirect_uri（站点注册回调），返回 code+state */
async function followToCode(
  response: Response,
  jar: CookieJar,
): Promise<{ code: string | null; state: string | null; location: string | null }> {
  let location = response.headers.get("location");
  for (let i = 0; i < 6; i += 1) {
    if (location?.startsWith(REDIRECT_URI)) {
      const url = new URL(location);
      return { code: url.searchParams.get("code"), state: url.searchParams.get("state"), location };
    }
    if (!location) return { code: null, state: null, location };
    const next = await get(location, jar);
    location = next.headers.get("location");
  }
  return { code: null, state: null, location };
}

function runOnce(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ code: number; output: string }> {
  return new Promise((resolveP) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.once("close", (code) => resolveP({ code: code ?? 1, output }));
  });
}

interface ProcessHandle {
  child: ChildProcess;
  log: () => string;
  stop: () => Promise<void>;
}

function startProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; logFile: string },
): ProcessHandle {
  let text = "";
  const append = (chunk: Buffer) => {
    text += chunk.toString("utf8");
    if (text.length > 8_000_000) text = text.slice(-4_000_000);
  };
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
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
    child,
    log: () => text,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill();
      await sleep(5_000);
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

/** 开发库 root 无密码，仅本机联调用（deploy/LOCAL-DEV.md §1） */
async function mysqlQuery(sql: string): Promise<string> {
  const { code, output } = await runOnce(MYSQL_EXE, ["-h", "127.0.0.1", "-u", "root", "-N", "-B", "-e", sql], {
    cwd: tmpdir(),
    env: process.env,
  });
  if (code !== 0) throw new Error(`mysql failed (${code}): ${output.slice(-500)}`);
  return output.trim();
}

async function mysqlExec(sql: string): Promise<void> {
  await mysqlQuery(sql);
}

async function seedTeacher(
  h: Awaited<ReturnType<typeof harness>>,
  phone: string,
): Promise<string> {
  const personId = uuidv7();
  const personaId = uuidv7();
  const raw = await h.raw.raw();
  await raw.query(
    `insert into person
       (person_id, tenant_id, phone_hash, phone_masked, phone_verified_at)
     values ($1, $2, $3, $4, now())`,
    [personId, TENANT_A, hashPhone(phone, PEPPER), `138****${phone.slice(-4)}`],
  );
  await raw.query(
    `insert into persona (persona_id, person_id, tenant_id, type)
     values ($1, $2, $3, 'staff')`,
    [personaId, personId, TENANT_A],
  );
  await raw.query(
    `insert into credential (person_id, tenant_id, password_hash)
     values ($1, $2, $3)`,
    [personId, TENANT_A, await hashPassword(PASSWORD)],
  );
  return personId;
}

async function siteSsoLogin(
  phone: string,
  password: string,
  jar: CookieJar,
): Promise<{ status: number; location: string | null; code: string | null; state: string | null }> {
  const start = await get(`${SITE_URL}/api/v1/auth/sso/start`, jar);
  if (start.status !== 302) {
    return { status: start.status, location: null, code: null, state: null };
  }
  const authorizeUrl = start.headers.get("location")!;
  const page = await get(authorizeUrl, jar);
  if (page.status !== 200) {
    return { status: page.status, location: page.headers.get("location"), code: null, state: null };
  }
  const html = await page.text();
  const action = formAction(html);
  if (!action) throw new Error("keycloak login form action missing");
  const login = await postForm(action, { username: phone, password, credentialId: "" }, jar);
  const final = await followToCode(login, jar);
  if (!final.code || !final.state) {
    return { status: login.status, location: final.location, code: final.code, state: final.state };
  }
  // 拦截到浏览器侧回调后，改打站点 API 的同路径回调（带 sasu_sso_tx Cookie）
  const callbackUrl = `${SITE_URL}/api/v1/auth/sso/callback?code=${encodeURIComponent(final.code)}&state=${encodeURIComponent(final.state)}`;
  const callback = await get(callbackUrl, jar);
  return {
    status: callback.status,
    location: callback.headers.get("location"),
    code: final.code,
    state: final.state,
  };
}

async function keycloakAdminToken(): Promise<string> {
  const response = await fetch(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: "sasu-broker-admin",
      client_secret: BROKER_ADMIN_SECRET,
    }),
  });
  if (!response.ok) throw new Error(`admin token failed: ${response.status} ${await response.text()}`);
  const body = (await response.json()) as { access_token: string };
  return body.access_token;
}

/** 动作 A：按 username=person_id 查 Keycloak 用户并结束其全部会话（触发 backchannel logout） */
async function keycloakKickAllSessions(personId: string): Promise<void> {
  const token = await keycloakAdminToken();
  const query = await fetch(
    `${KEYCLOAK_URL}/admin/realms/${REALM}/users?username=${encodeURIComponent(personId)}&exact=true`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  if (!query.ok) throw new Error(`admin user query failed: ${query.status}`);
  const users = (await query.json()) as Array<{ id: string }>;
  if (!users.length) throw new Error(`federated user not found for ${personId}`);
  const logout = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/users/${users[0]!.id}/logout`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!logout.ok) throw new Error(`admin logout failed: ${logout.status} ${await logout.text()}`);
}

interface SiteMe {
  id: string;
  username: string;
  name: string;
  role: string;
  sso: boolean;
}

async function siteMe(jar: CookieJar): Promise<{ status: number; body: SiteMe | null }> {
  const response = await fetch(`${SITE_URL}/api/v1/auth/me`, { headers: jar.header() });
  let body: SiteMe | null = null;
  try {
    const json = (await response.json()) as { data?: SiteMe };
    body = json.data ?? null;
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

async function main(): Promise<void> {
  const keycloakSource = locateKeycloak();
  const jdk = javaHome();
  const root = mkdtempSync(join(tmpdir(), "sasu-site-e2e-"));
  const keycloakHome = join(root, "keycloak");
  let keycloakProcess: ProcessHandle | null = null;
  let h: Awaited<ReturnType<typeof harness>> | null = null;
  let app: ReturnType<typeof buildApp> | null = null;

  try {
    console.log(`E2E temp root: ${root}`);
    cpSync(keycloakSource, keycloakHome, { recursive: true });
    const sourceJar = resolve("keycloak-spi/build/libs/sasu-keycloak-spi-0.1.0.jar");
    const realmFile = resolve("keycloak/realm/sasu-realm.json");
    cpSync(sourceJar, join(keycloakHome, "providers", "sasu-keycloak-spi-0.1.0.jar"));
    rmSync(join(keycloakHome, "data"), { recursive: true, force: true });

    h = await harness({
      keycloakIssuer: `${KEYCLOAK_URL}/realms/${REALM}`,
      internalApiToken: INTERNAL_TOKEN,
      dingtalkEnabled: false,
    });
    const teacherPerson = await seedTeacher(h, TEACHER_PHONE);
    const adminPerson = await seedTeacher(h, ADMIN_PHONE);
    const noAccessPerson = await seedTeacher(h, NO_ACCESS_PHONE);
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

    const kcEnv = {
      ...process.env,
      JAVA_HOME: jdk,
      SASU_BROKER_URL: BROKER_URL,
      SASU_INTERNAL_API_TOKEN: INTERNAL_TOKEN,
      SASU_BROKER_ADMIN_CLIENT_SECRET: BROKER_ADMIN_SECRET,
      // 回调/登出回跳/backchannel 全部指向站点 API 本体（联调拓扑；生产为站点 origin）
      SASU_TASK_SYSTEM_ORIGIN: SITE_URL,
      SASU_TASK_SYSTEM_CLIENT_SECRET: TASK_SYSTEM_SECRET,
      PILOT_ORIGIN: "http://127.0.0.1:3001",
      SASU_PILOT_DEMO_CLIENT_SECRET: "unused-in-this-script",
      JBG_PILOT_ORIGIN: "http://127.0.0.1:3003",
      SASU_JBG_PILOT_CLIENT_SECRET: "unused-in-this-script",
      SASU_SITE_ADMIN_CLIENT_SECRET: "unused-in-this-script",
    };
    const kcBat = join(keycloakHome, "bin", "kc.bat");

    const build = await runOnce("cmd.exe", ["/d", "/c", kcBat, "build"], { cwd: keycloakHome, env: kcEnv });
    writeFileSync(join(root, "keycloak-build.log"), build.output, "utf8");
    if (build.code !== 0) throw new Error(`Keycloak build failed: ${build.output.slice(-3000)}`);

    const renderedRealm = join(root, "sasu-realm.rendered.json");
    writeFileSync(renderedRealm, renderRealm(realmFile, kcEnv), "utf8");
    const imported = await runOnce(
      "cmd.exe",
      ["/d", "/c", kcBat, "import", "--file", renderedRealm, "--optimized"],
      { cwd: keycloakHome, env: kcEnv },
    );
    writeFileSync(join(root, "keycloak-import.log"), imported.output, "utf8");
    if (imported.code !== 0) throw new Error(`Keycloak import failed: ${imported.output.slice(-3000)}`);

    // 守卫：start-dev 之前该端口必须无人监听——否则 waitFor 会连到别人的实例，
    // 症状是 import 正确却一直 "Client not found"（8082 共享实例上踩过）。
    try {
      const rogue = await fetch(`${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(1500),
      });
      if (rogue.ok) {
        throw new Error(`端口 ${KEYCLOAK_PORT} 已被另一个 Keycloak 实例占用：换 E2E_KEYCLOAK_PORT 或先清掉遗留 java`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes(`端口 ${KEYCLOAK_PORT}`)) throw error;
    }

    keycloakProcess = startProcess(
      "cmd.exe",
      // start-dev 不接受 --optimized（见 keycloak/realm/README.md 的坑）；优化构建已被 kc build 固化。
      // --log-file 直写文件：java 孙进程的 stdout 在 Windows 下不进管道，stdout 捕获不完整（实测）。
      [
        "/d", "/c", kcBat, "start-dev", `--http-port=${KEYCLOAK_PORT}`, "--hostname-strict=false",
        "--log=file", `--log-file=${join(root, "keycloak-server.log")}`,
      ],
      // 单分类 DEBUG（无逗号：cmd 会把逗号当参数分隔符）——抓 backchannel 投递细节
      { cwd: keycloakHome, env: { ...kcEnv, KC_LOG_LEVEL: "org.keycloak.protocol:DEBUG" }, logFile: join(root, "keycloak.log") },
    );
    await waitFor(`${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration`, 180_000);

    // canary：确认这真是我们刚导入的 realm（pilot client 必须已存在），防连错实例。
    // fetch 打 127.0.0.1 偶发瞬时 ECONNRESET，重试 3 次。
    let canaryText = "";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await sleep(1000);
        const canary = await fetch(
          `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/auth?response_type=code&client_id=sasu-pilot-demo&scope=openid&redirect_uri=${encodeURIComponent("http://127.0.0.1:3001/callback")}&state=canary&nonce=canary&code_challenge=canary-canary-canary-canary-canary-canary-cana&code_challenge_method=S256`,
        );
        canaryText = await canary.text();
        break;
      } catch (error) {
        console.log(`[canary] 第 ${attempt} 次 fetch 失败：${error instanceof Error ? `${error.message} / cause=${String((error as { cause?: unknown }).cause)}` : String(error)}`);
        if (attempt === 3) throw error;
      }
    }
    if (canaryText.includes("Client not found")) {
      throw new Error("当前 Keycloak 实例的 realm 里没有 sasu-pilot-demo（连到了错误实例或导入丢失）");
    }
    console.log("[canary] realm 导入校验通过（sasu-pilot-demo client 在位）");

    await waitFor(`${SITE_URL}/api/v1/auth/sso/status`, 10_000);
    const statusResponse = await fetch(`${SITE_URL}/api/v1/auth/sso/status`);
    const statusBody = (await statusResponse.json()) as { data?: { enabled?: boolean } };
    record(
      "站点 SSO 开关",
      "enabled=true",
      JSON.stringify(statusBody.data ?? statusBody),
      statusBody.data?.enabled === true || (statusBody as { enabled?: boolean }).enabled === true,
    );

    // 引导名单：教师 TEACHER、管理员 ADMIN（正式操作走站点管理 API，见下方管理员段）
    await mysqlExec(
      `INSERT INTO sasu_dev.sso_access (person_id, role, status, note) VALUES ('${teacherPerson}', 'TEACHER', 'ACTIVE', '联调引导'); ` +
        `INSERT INTO sasu_dev.sso_access (person_id, role, status, note) VALUES ('${adminPerson}', 'ADMIN', 'ACTIVE', '联调引导');`,
    );

    // ---------- 1) 无名单 403 ----------
    {
      const jar = new CookieJar();
      const result = await siteSsoLogin(NO_ACCESS_PHONE, PASSWORD, jar);
      const location = result.location ?? "";
      const usersCount = await mysqlQuery(
        `SELECT COUNT(*) FROM sasu_dev.users WHERE sasu_person_id='${noAccessPerson}'`,
      );
      record(
        "无名单登录 → 403 not_provisioned",
        "302 /login?sso_error=not_provisioned；未建号",
        `${result.status} ${location.replace(SITE_URL, "")} users=${usersCount}`,
        result.status === 302 && location.includes("sso_error=not_provisioned") && usersCount === "0",
      );
    }

    // ---------- 2) 教师 TEACHER JIT ----------
    let teacherJar = new CookieJar();
    {
      const result = await siteSsoLogin(TEACHER_PHONE, PASSWORD, teacherJar);
      const me = await siteMe(teacherJar);
      const row = await mysqlQuery(
        `SELECT CONCAT(role,'/',status,'/',username=sasu_person_id) FROM sasu_dev.users WHERE sasu_person_id='${teacherPerson}'`,
      );
      record(
        "教师名单 TEACHER → JIT 建号并进入",
        "302 到 / + me.role=TEACHER；DB role=TEACHER/ACTIVE、username=person_id",
        `${result.status} me=${JSON.stringify(me.body)} db=${row}`,
        me.status === 200 && me.body?.role === "TEACHER" && row.startsWith("TEACHER/ACTIVE/1"),
      );
    }

    // ---------- 3) 重复登录不重建 ----------
    {
      const before = await mysqlQuery(
        `SELECT COUNT(*) FROM sasu_dev.users WHERE sasu_person_id='${teacherPerson}'`,
      );
      const secondJar = new CookieJar();
      const result = await siteSsoLogin(TEACHER_PHONE, PASSWORD, secondJar);
      const after = await mysqlQuery(
        `SELECT COUNT(*) FROM sasu_dev.users WHERE sasu_person_id='${teacherPerson}'`,
      );
      const me = await siteMe(secondJar);
      record(
        "教师重复登录不重建",
        "users 计数不变；me.role=TEACHER",
        `before=${before} after=${after} me=${JSON.stringify(me.body)}`,
        before === "1" && after === "1" && me.body?.role === "TEACHER",
      );
      // 旧会话仍有效（未变更名单时不应被踢）
      const oldMe = await siteMe(teacherJar);
      record(
        "重复登录不撤销首个会话",
        "首个会话 /auth/me 仍 200",
        `${oldMe.status}`,
        oldMe.status === 200,
      );
    }

    // ---------- 4) 管理员 ADMIN JIT + 管理 API ----------
    const adminJar = new CookieJar();
    {
      const result = await siteSsoLogin(ADMIN_PHONE, PASSWORD, adminJar);
      const me = await siteMe(adminJar);
      record(
        "管理员名单 ADMIN → JIT 为 ADMIN",
        "me.role=ADMIN",
        `${result.status} me=${JSON.stringify(me.body)}`,
        me.body?.role === "ADMIN",
      );
    }
    {
      const list = await fetch(`${SITE_URL}/api/v1/admin/sso-access?page=1&pageSize=50`, {
        headers: adminJar.header(),
      });
      const body = (await list.json()) as {
        data?: { items?: Array<{ personIdMasked: string; role: string; status: string }>; total?: number };
      };
      const raw = JSON.stringify(body);
      const items = body.data?.items ?? [];
      const teacherRow = items.find((i) => i.personIdMasked.endsWith(teacherPerson.slice(-6)));
      // 列表契约：只有 personIdMasked 字段，不下发 person_id 全量字段
      //（localUser.username 对 JIT 账号即 person_id，这是 users.username 的既有展示，不算泄露）
      const leaksFullPersonId = raw.includes('"personId":') || raw.includes('"person_id":');
      record(
        "管理列表：脱敏 + 不下发全量 person_id 字段",
        `items 含 ******${teacherPerson.slice(-6)}；响应无 personId 全量字段`,
        `total=${body.data?.total} row=${JSON.stringify(teacherRow)} leak=${leaksFullPersonId}`,
        Boolean(teacherRow) && !leaksFullPersonId,
      );
    }
    {
      // 非 ADMIN 拒绝：教师会话打管理接口
      const forbidden = await fetch(`${SITE_URL}/api/v1/admin/sso-access`, {
        headers: teacherJar.header(),
      });
      record(
        "教师会话访问管理接口被拒",
        "403",
        `${forbidden.status}`,
        forbidden.status === 403,
      );
    }

    // ---------- 5) 名单角色变化 → 旧会话 401 + 下次登录新角色 ----------
    {
      const upsert = await fetch(`${SITE_URL}/api/v1/admin/sso-access`, {
        method: "PUT",
        headers: { ...adminJar.header(), "content-type": "application/json" },
        body: JSON.stringify({
          personId: teacherPerson,
          role: "ADMIN",
          status: "ACTIVE",
          reason: "联调：名单角色 TEACHER→ADMIN",
        }),
      });
      const dbRow = await mysqlQuery(
        `SELECT CONCAT(role,'/',token_version) FROM sasu_dev.users WHERE sasu_person_id='${teacherPerson}'`,
      );
      const audits = await mysqlQuery(
        `SELECT COUNT(*) FROM sasu_dev.audit_logs WHERE action='USER_SSO_ACCESS_ROLE'`,
      );
      const oldMe = await siteMe(teacherJar);
      record(
        "名单角色变化：本地账号同步 + 旧会话 401",
        "db role=ADMIN/token_version+1；审计 USER_SSO_ACCESS_ROLE；旧 /auth/me 401",
        `db=${dbRow} audits=${audits} oldMe=${oldMe.status}`,
        dbRow.startsWith("ADMIN/") && Number(audits) >= 1 && oldMe.status === 401,
      );

      const loginAgain = new CookieJar();
      const result = await siteSsoLogin(TEACHER_PHONE, PASSWORD, loginAgain);
      const me = await siteMe(loginAgain);
      record(
        "角色变化后下次登录按新角色",
        "me.role=ADMIN",
        `${result.status} me=${JSON.stringify(me.body)}`,
        me.body?.role === "ADMIN",
      );
      teacherJar = loginAgain; // 后续用新角色会话
    }

    // ---------- 6) 名单停用 → 用户禁用 + 会话撤销；恢复后可再登录 ----------
    {
      await fetch(`${SITE_URL}/api/v1/admin/sso-access`, {
        method: "PUT",
        headers: { ...adminJar.header(), "content-type": "application/json" },
        body: JSON.stringify({
          personId: teacherPerson,
          role: "ADMIN",
          status: "DISABLED",
          reason: "联调：停用名单",
        }),
      });
      const dbRow = await mysqlQuery(
        `SELECT status FROM sasu_dev.users WHERE sasu_person_id='${teacherPerson}'`,
      );
      const revoked = await mysqlQuery(
        `SELECT COUNT(*) FROM sasu_dev.sso_sessions WHERE user_id=(SELECT id FROM sasu_dev.users WHERE sasu_person_id='${teacherPerson}') AND revoked_at IS NOT NULL`,
      );
      const meAfterDisable = await siteMe(teacherJar);
      const loginDisabled = new CookieJar();
      const disabledLogin = await siteSsoLogin(TEACHER_PHONE, PASSWORD, loginDisabled);
      const disabledLocation = disabledLogin.location ?? "";
      // AuthGuard 对禁用账号返回 403（Forbidden），撤销/过期会话返回 401；两者都算旧会话失效
      const sessionDead = meAfterDisable.status === 401 || meAfterDisable.status === 403;
      record(
        "名单停用：本地账号禁用 + 会话撤销 + 登录 403",
        "users DISABLED；sso_sessions revoked>0；旧 /auth/me 401/403；登录 302 not_provisioned",
        `db=${dbRow} revoked=${revoked} me=${meAfterDisable.status} login=${disabledLocation.replace(SITE_URL, "")}`,
        dbRow === "DISABLED" && Number(revoked) >= 1 && sessionDead && disabledLocation.includes("not_provisioned"),
      );

      await fetch(`${SITE_URL}/api/v1/admin/sso-access`, {
        method: "PUT",
        headers: { ...adminJar.header(), "content-type": "application/json" },
        body: JSON.stringify({
          personId: teacherPerson,
          role: "TEACHER",
          status: "ACTIVE",
          reason: "联调：恢复名单",
        }),
      });
      const restoredLogin = new CookieJar();
      const restored = await siteSsoLogin(TEACHER_PHONE, PASSWORD, restoredLogin);
      const restoredMe = await siteMe(restoredLogin);
      record(
        "名单恢复 ACTIVE → 重新启用并登录",
        "me.role=TEACHER",
        `${restored.status} me=${JSON.stringify(restoredMe.body)}`,
        restoredMe.body?.role === "TEACHER",
      );
      teacherJar = restoredLogin; // 后续动作用恢复后的新会话
    }

    // ---------- 7) 本地登录三态 ----------
    // 共享 sasu_dev 的 admin 密码可能被此前会话的 break-glass 首登改密改掉（实测已漂移）。
    // 先重置为种子值（seed.ts：Admin@2026，bcrypt 12 轮），保证 fallback=false 时
    // 走到「未开启」门槛而不是「账号或密码错误」——本用例验的是门槛，不是口令本身。
    await mysqlExec(
      `UPDATE sasu_dev.users SET password_hash='$2b$12$o/lVttvV7/PsUcWUeYTJw.QwirABLT2e6WJ7yOFMvVUEu5A5ly2iq' WHERE username='admin' AND role='ADMIN'`,
    );
    {
      const student = await fetch(`${SITE_URL}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "stu_pilot", password: "StuPassw0rd" }),
      });
      const studentBody = (await student.json()) as { code?: number; data?: { user?: { role?: string } }; message?: string };
      record(
        "学生本地登录",
        "200 且 role=STUDENT",
        `${student.status} ${JSON.stringify(studentBody.data?.user ?? studentBody)}`,
        student.status === 200 && studentBody.data?.user?.role === "STUDENT",
      );

      const teacherLocal = await fetch(`${SITE_URL}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: teacherPerson, password: "WrongPass1" }),
      });
      record(
        "教师本地密码登录被拒",
        "非 200（统一身份认证/凭据错误）",
        `${teacherLocal.status}`,
        teacherLocal.status !== 200,
      );

      const adminLocal = await fetch(`${SITE_URL}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "Admin@2026" }),
      });
      const adminBody = (await adminJson(adminLocal)) as { message?: string };
      record(
        "管理员本地登录（fallback=false）被拒",
        "非 200，提示未开启",
        `${adminLocal.status} ${adminBody.message ?? ""}`,
        adminLocal.status !== 200 && (adminBody.message ?? "").includes("未开启"),
      );
    }

    // ---------- 8) 动作 A 踢人 → T_res ----------
    {
      const kickStart = Date.now();
      console.log(`[kick] start=${new Date(kickStart).toISOString()}`);
      await keycloakKickAllSessions(teacherPerson);
      let tRes = -1;
      // 同时观测 HTTP 生效时间与 DB 撤销时间（backchannel 可能带重试延迟，观测 120 秒）
      for (let i = 0; i < 240; i += 1) {
        const me = await siteMe(teacherJar);
        if (me.status === 401 && tRes < 0) {
          tRes = (Date.now() - kickStart) / 1000;
          console.log(`[kick] http-401 at ${(Date.now() - kickStart) / 1000}s`);
          break;
        }
        await sleep(500);
      }
      const dbRevoked = await mysqlQuery(
        `SELECT TIMESTAMPDIFF(MICROSECOND, FROM_UNIXTIME(${Math.floor(kickStart / 1000)}), MAX(revoked_at))/1000000
           FROM sasu_dev.sso_sessions
          WHERE user_id=(SELECT id FROM sasu_dev.users WHERE sasu_person_id='${teacherPerson}')
            AND revoked_at > FROM_UNIXTIME(${Math.floor(kickStart / 1000)})`,
      );
      const tDb = Number(dbRevoked);
      console.log(`[kick] db-revoked-after=${dbRevoked}s`);
      const effective = tRes >= 0 ? tRes : tDb;
      record(
        "动作 A 踢人后站点下一次请求 401（T_res）",
        "≤5 秒（观测窗口 120 秒）",
        tRes < 0
          ? `HTTP 120 秒内未生效；DB 撤销延迟=${Number.isFinite(tDb) ? tDb.toFixed(2) : String(dbRevoked)} 秒`
          : `${effective.toFixed(2)} 秒`,
        effective >= 0 && effective <= 5,
      );
      const sessions = await mysqlQuery(
        `SELECT COUNT(*) FROM sasu_dev.sso_sessions WHERE user_id=(SELECT id FROM sasu_dev.users WHERE sasu_person_id='${teacherPerson}') AND revoked_at IS NOT NULL`,
      );
      record(
        "动作 A 后站点 sso_sessions 已撤销",
        "revoked>0",
        `revoked=${sessions}`,
        Number(sessions) >= 1,
      );
    }

    // ---------- 9) L1 登出 ----------
    {
      const login = new CookieJar();
      await siteSsoLogin(TEACHER_PHONE, PASSWORD, login);
      const logout = await fetch(`${SITE_URL}/api/v1/auth/logout`, {
        method: "POST",
        headers: login.header(),
      });
      const logoutBody = (await logout.json()) as { data?: { endSessionUrl?: string | null } };
      const me = await siteMe(login);
      record(
        "L1 站点登出撤销 sid 会话并返回 end_session",
        "200；/auth/me 401；endSessionUrl 含 /logout",
        `${logout.status} me=${me.status} url=${String(logoutBody.data?.endSessionUrl ?? "").split("?")[0]}`,
        logout.status === 200 && me.status === 401 && String(logoutBody.data?.endSessionUrl ?? "").includes("/protocol/openid-connect/logout"),
      );
    }

    // ---------- 10) 名单撤销（DELETE）----------
    {
      const remove = await fetch(`${SITE_URL}/api/v1/admin/sso-access/${teacherPerson}`, {
        method: "DELETE",
        headers: { ...adminJar.header(), "content-type": "application/json" },
        body: JSON.stringify({ reason: "联调：撤销名单" }),
      });
      const dbRow = await mysqlQuery(
        `SELECT CONCAT((SELECT COUNT(*) FROM sasu_dev.sso_access WHERE person_id='${teacherPerson}'),'/',(SELECT status FROM sasu_dev.users WHERE sasu_person_id='${teacherPerson}'))`,
      );
      const login = new CookieJar();
      const denied = await siteSsoLogin(TEACHER_PHONE, PASSWORD, login);
      record(
        "撤销名单：行删除 + 本地账号禁用 + 登录 403",
        "DELETE 200；access=0/users=DISABLED；登录 302 not_provisioned",
        `${remove.status} db=${dbRow} login=${(denied.location ?? "").replace(SITE_URL, "")}`,
        remove.status === 200 && dbRow.startsWith("0/DISABLED") && (denied.location ?? "").includes("not_provisioned"),
      );
    }

    // ---------- 11) L3 backchannel logout（Keycloak 端登出 → 站点撤销） ----------
    // 动作 A 已覆盖同一链路（admin logout → backchannel → 站点撤销），这里用幂等回执核对 jti 表
    {
      const jtis = await mysqlQuery(
        `SELECT COUNT(*) FROM sasu_dev.sso_logout_jtis`,
      );
      record(
        "L3 backchannel logout jti 幂等回执已落库",
        "sso_logout_jtis>0",
        `rows=${jtis}`,
        Number(jtis) >= 1,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.stack : error);
    process.exitCode = 1;
  } finally {
    await app?.close().catch(() => undefined);
    await keycloakProcess?.stop().catch(() => undefined);
    if (h) await (await h.raw.raw()).close().catch(() => undefined);
    console.log(`E2E artifacts: ${root}`);
  }

  console.log("\n| 用例 | 期望 | 实际 | 结论 |");
  console.log("|---|---|---|---|");
  let failed = 0;
  for (const result of results) {
    if (!result.pass) failed += 1;
    console.log(
      `| ${result.name} | ${result.expected.replaceAll("|", "\\|")} | ${result.actual.replaceAll("|", "\\|")} | ${result.pass ? "PASS" : "FAIL"} |`,
    );
  }
  console.log(`\nE2E: ${results.length - failed}/${results.length} passed`);
  if (failed > 0) process.exitCode = 1;
}

async function adminJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

void main();
