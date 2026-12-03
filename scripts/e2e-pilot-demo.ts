/**
 * sasu-pilot-demo（第 2 个 OIDC 试点）真实联调：
 * PGlite broker(18080) + Keycloak 26.0.7(8092，可用 PILOT_E2E_KC_PORT 覆盖) + pilot demo(3001)，教师密码登录全链路。
 * 注意：8082 是用户/其他会话管理的共享 Keycloak，本脚本默认不与其争用（见 keycloak/realm/README.md）。
 *
 * 用例矩阵：未登录 302 → authorize(PKCE S256) → 完整登录显示 sub/active_persona →
 * state 重放 400 → 动作 A 踢人 T_res（BC logout 删会话）→ L1 前端登出。
 *
 * Run: node --import tsx scripts/e2e-pilot-demo.ts [--hold]
 *   --hold：跑完矩阵不清理进程（供 Playwright 浏览器验收），需手动 taskkill。
 */
import { spawn, type ChildProcess } from "node:child_process";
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
const KEYCLOAK_PORT = Number.parseInt(process.env.PILOT_E2E_KC_PORT ?? "8092", 10);
const DEMO_PORT = 3001;
const BROKER_URL = `http://127.0.0.1:${BROKER_PORT}`;
const KEYCLOAK_URL = `http://127.0.0.1:${KEYCLOAK_PORT}`;
const DEMO_URL = `http://127.0.0.1:${DEMO_PORT}`;
const REALM = "sasu";
const DEMO_CLIENT_ID = "sasu-pilot-demo";
const DEMO_CALLBACK_PREFIX = `${DEMO_URL}/callback`;
const INTERNAL_TOKEN = "test-internal-token-0123456789abcdef";
const BROKER_ADMIN_SECRET = "e2e-broker-admin-secret-0123456789abcdef";
const PILOT_DEMO_SECRET = "e2e-pilot-demo-secret-0123456789abcdef";
const PASSWORD = "Passw0rd!";
const TEACHER_PHONE = "13800000031";
const PILOT_HOME = process.env.PILOT_DEMO_HOME?.trim() || "D:\\GYH\\coding\\git\\sasu-pilot-demo";
const HOLD = process.argv.includes("--hold");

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
  const candidates = [join(tmpdir(), "keycloak-26.0.7-import"), join(tmpdir(), "keycloak-26.0.7")];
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
}

async function get(url: string, jar: CookieJar): Promise<Response> {
  return fetch(url, { redirect: "manual", headers: jar.header() }).then((response) => {
    jar.capture(response);
    return response;
  });
}

/** Location 头可能是相对路径（demo 302 "/"），按来源 URL 解析成绝对地址 */
function res(base: string, location: string | null): string | null {
  if (!location) return null;
  if (/^https?:\/\//i.test(location)) return location;
  return new URL(location, base).toString();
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
    if (text.length > 4_000_000) text = text.slice(-2_000_000);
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
    log: () => text,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill();
      await sleep(5_000);
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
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

/** 教师浏览器式登录：/login → authorize → Keycloak 表单 → callback → 建本地会话 */
async function demoLogin(
  phone: string,
  password: string,
  jar: CookieJar,
): Promise<{ profileStatus: number; profileBody: string; loginRedirect: string | null; trace: string[] }> {
  const trace: string[] = [];
  const start = await get(`${DEMO_URL}/login`, jar);
  const authorizeUrl = start.headers.get("location");
  trace.push(`/login → ${start.status} → ${authorizeUrl ?? "(none)"}`);
  if (start.status !== 302 || !authorizeUrl) {
    return { profileStatus: start.status, profileBody: "", loginRedirect: authorizeUrl, trace };
  }
  const page = await get(authorizeUrl, jar);
  const pageText = await page.text();
  if (page.status !== 200) {
    trace.push(`authorize → ${page.status} FULL BODY: ${pageText.replaceAll(/\s+/g, " ").slice(0, 3000)}`);
  }
  if (page.status !== 200) {
    return { profileStatus: page.status, profileBody: "", loginRedirect: authorizeUrl, trace };
  }
  const action = res(authorizeUrl, formAction(pageText));
  if (!action) {
    trace.push("authorize 200 但无登录表单（可能已是登录态或错误页）");
    return { profileStatus: 0, profileBody: pageText, loginRedirect: authorizeUrl, trace };
  }
  const login = await postForm(action, { username: phone, password, credentialId: "" }, jar);
  trace.push(`login POST → ${login.status}`);
  // 跟随 302 直到回调被 demo 处理完、落到个人页（demo 侧服务端换 token；Location 可能为相对路径）
  let current: string | null = null;
  let location = res(action, login.headers.get("location"));
  let profileStatus = 0;
  let profileBody = "";
  for (let i = 0; i < 8; i += 1) {
    if (!location) break;
    const next = await get(location, jar);
    const body = next.status === 200 ? await next.text() : "";
    trace.push(`follow → ${next.status} ${next.headers.get("location") ?? "(end)"} ${next.status !== 200 && next.status !== 302 ? body.slice(0, 300).replaceAll(/\s+/g, " ") : ""}`);
    if (next.status === 200) {
      profileStatus = 200;
      profileBody = body;
      break;
    }
    current = location;
    location = res(current, next.headers.get("location"));
  }
  return { profileStatus, profileBody, loginRedirect: authorizeUrl, trace };
}

function printTrace(trace: string[]): void {
  for (const line of trace.slice(-6)) console.log(`  [trace] ${line}`);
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
  const query = await fetch(
    `${KEYCLOAK_URL}/admin/realms/${REALM}/users?username=${encodeURIComponent(personId)}&exact=true`,
    { headers: { authorization: `Bearer ${access_token}` } },
  );
  if (!query.ok) throw new Error(`admin user query failed: ${query.status}`);
  const users = (await query.json()) as Array<{ id: string }>;
  if (!users.length) throw new Error(`federated user not found for ${personId}`);
  const logout = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/users/${users[0]!.id}/logout`, {
    method: "POST",
    headers: { authorization: `Bearer ${access_token}` },
  });
  if (!logout.ok) throw new Error(`admin logout failed: ${logout.status} ${await logout.text()}`);
}

async function demoHealth(): Promise<{ sessions: number; jtis: number }> {
  const response = await fetch(`${DEMO_URL}/health`);
  return (await response.json()) as { sessions: number; jtis: number };
}

async function main(): Promise<void> {
  const keycloakSource = locateKeycloak();
  const jdk = javaHome();
  const root = mkdtempSync(join(tmpdir(), "sasu-pilot-e2e-"));
  const keycloakHome = join(root, "keycloak");
  let keycloakProcess: ProcessHandle | null = null;
  let demoProcess: ProcessHandle | null = null;
  let h: Awaited<ReturnType<typeof harness>> | null = null;
  let app: ReturnType<typeof buildApp> | null = null;

  try {
    console.log(`E2E temp root: ${root}`);
    if (!existsSync(join(PILOT_HOME, "src", "server.ts"))) {
      throw new Error(`pilot demo home not found: ${PILOT_HOME} (set PILOT_DEMO_HOME)`);
    }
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
      SASU_TASK_SYSTEM_ORIGIN: "http://127.0.0.1:3000",
      SASU_TASK_SYSTEM_CLIENT_SECRET: "unused-in-this-script",
      PILOT_ORIGIN: DEMO_URL,
      SASU_PILOT_DEMO_CLIENT_SECRET: PILOT_DEMO_SECRET,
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

    // 守卫 1：start-dev 之前该端口必须无人监听——否则 waitFor 会连到别人的实例（本会话踩过：
    // 连到共享 8082 实例导致 import 正确却一直 "Client not found"）。
    try {
      const rogue = await fetch(`${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(1500),
      });
      if (rogue.ok) {
        throw new Error(`端口 ${KEYCLOAK_PORT} 已被另一个 Keycloak 实例占用：换 PILOT_E2E_KC_PORT 或先清掉遗留 java`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes(`端口 ${KEYCLOAK_PORT}`)) throw error;
    }

    keycloakProcess = startProcess(
      "cmd.exe",
      ["/d", "/c", kcBat, "start-dev", `--http-port=${KEYCLOAK_PORT}`, "--hostname-strict=false"],
      // 单分类 DEBUG（无逗号：cmd 会把逗号当参数分隔符，见 keycloak/realm/README.md 的坑）
      { cwd: keycloakHome, env: { ...kcEnv, KC_LOG_LEVEL: "org.keycloak.protocol:DEBUG" }, logFile: join(root, "keycloak.log") },
    );
    await waitFor(`${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration`, 180_000);

    // 守卫 2：确认这真是我们刚导入的 realm（pilot client 必须已存在）。
    // fetch 在本机偶发瞬时 ECONNRESET，重试 3 次；challenge 用合法 43 位，避免触发 PKCE 参数错误页。
    let canaryText = "";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await sleep(1000);
        const canary = await fetch(
          `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/auth?response_type=code&client_id=sasu-pilot-demo&scope=openid&redirect_uri=${encodeURIComponent(`${DEMO_URL}/callback`)}&state=canary&nonce=canary&code_challenge=canary-canary-canary-canary-canary-canary-cana&code_challenge_method=S256`,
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
    console.log("[canary] pilot client 在当前 Keycloak 实例上存在 ✓");

    // 守卫 3：demo 端口也不能被占（否则 waitFor 探到的是旧 demo，测试结果全错）
    try {
      const rogueDemo = await fetch(`${DEMO_URL}/health`, { signal: AbortSignal.timeout(1500) });
      if (rogueDemo.ok) {
        throw new Error("3001 已被另一个 demo 实例占用：先 taskkill 遗留 node 再跑本脚本");
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("3001")) throw error;
    }

    demoProcess = startProcess(
      "node",
      ["--import", "tsx", "src/server.ts"],
      {
        cwd: PILOT_HOME,
        env: {
          ...process.env,
          PILOT_PORT: String(DEMO_PORT),
          PILOT_ISSUER: `${KEYCLOAK_URL}/realms/${REALM}`,
          PILOT_CLIENT_ID: DEMO_CLIENT_ID,
          PILOT_CLIENT_SECRET: PILOT_DEMO_SECRET,
          PILOT_ORIGIN: DEMO_URL,
        },
        logFile: join(root, "pilot-demo.log"),
      },
    );
    await waitFor(`${DEMO_URL}/health`, 30_000);

    // ---------- 1) 未登录访问 / → 302 /login ----------
    {
      const jar = new CookieJar();
      const home = await get(`${DEMO_URL}/`, jar);
      record(
        "未登录访问个人页",
        "302 /login（no-store）",
        `${home.status} ${home.headers.get("location") ?? ""} cc=${home.headers.get("cache-control") ?? ""}`,
        home.status === 302 && home.headers.get("location") === "/login",
      );
    }

    // ---------- 2) authorize 携带 PKCE S256 ----------
    {
      const jar = new CookieJar();
      const start = await get(`${DEMO_URL}/login`, jar);
      const url = new URL(start.headers.get("location") ?? "http://invalid/");
      record(
        "authorize 请求含 PKCE S256 + state + nonce",
        "code_challenge_method=S256；三参数齐全",
        `method=${url.searchParams.get("code_challenge_method")} challenge=${(url.searchParams.get("code_challenge") ?? "").length}ch state=${Boolean(url.searchParams.get("state"))} nonce=${Boolean(url.searchParams.get("nonce"))}`,
        url.searchParams.get("code_challenge_method") === "S256" &&
          (url.searchParams.get("code_challenge") ?? "").length === 43 &&
          Boolean(url.searchParams.get("state")) &&
          Boolean(url.searchParams.get("nonce")),
      );
    }

    // ---------- 3) 完整登录：显示 sub/active_persona ----------
    const teacherJar = new CookieJar();
    let callbackUrl: string | null = null;
    {
      const login = await demoLogin(TEACHER_PHONE, PASSWORD, teacherJar);
      const hasSub = login.profileBody.includes(teacherPerson);
      const personaOk = login.profileBody.includes("active_persona") && login.profileBody.includes("staff");
      record(
        "教师密码登录 → 个人页显示 sub/active_persona",
        "200；sub=person_id；active_persona=staff",
        `status=${login.profileStatus} sub命中=${hasSub} persona命中=${personaOk}`,
        login.profileStatus === 200 && hasSub && personaOk,
      );
      if (login.profileStatus !== 200) printTrace(login.trace);
      // 记录回调 URL（供 state 重放用例）
      const start = await get(`${DEMO_URL}/login`, new CookieJar());
      const authorizeUrl = start.headers.get("location") ?? "";
      const stateMatch = authorizeUrl.match(/[?&]state=([^&]+)/);
      if (stateMatch) {
        callbackUrl = `${DEMO_CALLBACK_PREFIX}?code=replayed-code&state=${stateMatch[1]}`;
      }
    }

    // ---------- 4) state 重放/伪造 → 400 ----------
    {
      const jar = new CookieJar();
      // 未知 state（未经过 /login 的回调）
      const replay = await get(`${DEMO_CALLBACK_PREFIX}?code=x&state=does-not-exist`, jar);
      record(
        "伪造/未知 state 回调",
        "400（state 不存在）",
        `${replay.status}`,
        replay.status === 400,
      );
      void callbackUrl;
    }

    // ---------- 5) 动作 A 踢人 → T_res ----------
    {
      const healthBefore = await demoHealth();
      const kickStart = Date.now();
      console.log(`[kick] start=${new Date(kickStart).toISOString()}`);
      await keycloakKickAllSessions(teacherPerson);
      let tRes = -1;
      for (let i = 0; i < 240; i += 1) {
        const probe = await get(`${DEMO_URL}/`, teacherJar);
        if (probe.status === 302 && probe.headers.get("location") === "/login") {
          tRes = (Date.now() - kickStart) / 1000;
          console.log(`[kick] demo-session-invalid at ${tRes.toFixed(2)}s`);
          break;
        }
        await sleep(500);
      }
      const healthAfter = await demoHealth();
      record(
        "动作 A 踢人 → BC logout 删除 demo 会话（T_res）",
        "≤5 秒（观测窗口 120 秒）；jtis≥1",
        `T_res=${tRes < 0 ? "120 秒内未生效" : `${tRes.toFixed(2)} 秒`} sessions ${healthBefore.sessions}→${healthAfter.sessions} jtis=${healthAfter.jtis}`,
        tRes >= 0 && tRes <= 5 && healthAfter.jtis >= 1,
      );
    }

    // ---------- 6) L1 前端登出 ----------
    {
      const jar = new CookieJar();
      const login = await demoLogin(TEACHER_PHONE, PASSWORD, jar);
      if (login.profileStatus !== 200) printTrace(login.trace);
      const logout = await get(`${DEMO_URL}/logout`, jar);
      const location = logout.headers.get("location") ?? "";
      const health = await demoHealth();
      record(
        "L1 前端登出：清本地会话 + 跳 end_session",
        "302 end_session；带 id_token_hint + post_logout_redirect_uri；会话归零",
        `${logout.status} ${location.split("?")[0]} hint=${location.includes("id_token_hint=")} plo=${location.includes("post_logout_redirect_uri=")} sessions=${health.sessions} cc=${logout.headers.get("cache-control")}`,
        logout.status === 302 &&
          location.includes("/protocol/openid-connect/logout") &&
          location.includes("id_token_hint=") &&
          location.includes("post_logout_redirect_uri=") &&
          logout.headers.get("cache-control") === "no-store" &&
          health.sessions === 0,
      );
      // 跟随 end_session 回来后再访问 → 回登录页
      if (location) {
        let loc = res(`${DEMO_URL}/`, location);
        for (let i = 0; i < 6 && loc; i += 1) {
          const next = await get(loc, jar);
          loc = res(loc, next.headers.get("location"));
        }
        const after = await get(`${DEMO_URL}/`, jar);
        record(
          "end_session 走完后个人页回到未登录",
          "302 /login",
          `${after.status} ${after.headers.get("location") ?? ""}`,
          after.status === 302 && after.headers.get("location") === "/login",
        );
      }
    }

    // ---------- 7) 会话 Cookie 静态核对（TTL 30 分钟 / HttpOnly / SameSite=Lax） ----------
    {
      const jar = new CookieJar();
      const start = await get(`${DEMO_URL}/login`, jar);
      const authorizeUrl = start.headers.get("location")!;
      const page = await get(authorizeUrl, jar);
      const action = res(authorizeUrl, formAction(await page.text()));
      if (!action) {
        record(
          "本地会话 Cookie 属性（TTL 1800s / HttpOnly / SameSite=Lax）",
          "Max-Age=1800；HttpOnly；SameSite=Lax",
          "authorize 页无登录表单（前置用例失败）",
          false,
        );
      } else {
        const login = await postForm(action, { username: TEACHER_PHONE, password: PASSWORD, credentialId: "" }, jar);
        let loc = res(action, login.headers.get("location"));
        let setCookie = "";
        for (let i = 0; i < 8 && loc; i += 1) {
          const next = await get(loc, jar);
          const candidate = next.headers.getSetCookie().find((c) => c.startsWith("pilot_demo_session="));
          if (candidate) setCookie = candidate;
          loc = res(loc, next.headers.get("location"));
        }
        record(
          "本地会话 Cookie 属性（TTL 1800s / HttpOnly / SameSite=Lax）",
          "Max-Age=1800；HttpOnly；SameSite=Lax",
          setCookie.replace(/pilot_demo_session=[^;]+/, "pilot_demo_session=<redacted>"),
          setCookie.includes("Max-Age=1800") && setCookie.includes("HttpOnly") && setCookie.includes("SameSite=Lax"),
        );
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.stack : error);
    process.exitCode = 1;
  } finally {
    if (HOLD) {
      console.log(`[hold] 环境保持运行（broker 18080 / keycloak 8082 / demo 3001），供浏览器验收。临时目录：${root}`);
      console.log(`[hold] Keycloak 登录账号：${TEACHER_PHONE} / ${PASSWORD}`);
    } else {
      await app?.close().catch(() => undefined);
      await demoProcess?.stop().catch(() => undefined);
      await keycloakProcess?.stop().catch(() => undefined);
      if (h) await (await h.raw.raw()).close().catch(() => undefined);
      console.log(`E2E artifacts: ${root}`);
    }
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
  if (HOLD) {
    await new Promise(() => undefined);
  }
}

void main();
