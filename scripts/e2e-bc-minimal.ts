/**
 * BC 投递最小复现（fix/bc-delivery 专项）：判定站点 e2e 18/19/20 的 T_res 异常
 * 是 Keycloak 投递问题、脚本会话选择问题，还是站点处理问题。
 *
 * 场景最小化：
 *  - sasu_bc 独立库（站点 API 3002 + DATABASE_URL 指向它）；broker PGlite 18080；
 *  - Keycloak 26.0.7 私有发行包（KEYCLOAK_HOME）+ 每轮全新 H2（--import-realm 启动导入）；
 *  - 一个教师、每轮仅一次登录、sso_sessions 恰好 1 行；
 *  - 动作 A（admin 全会话终止）；异常轮自动补动作 B（DELETE /sessions/{sid} 定向撤销）对照。
 *
 * 变量设计：偶数轮 kick 延迟 ~0ms、奇数轮 ~6s（验证“新建会话过新导致 BC 派发丢失”假设）。
 *
 * Run: KEYCLOAK_HOME=<私有发行包> E2E_SITE_URL=http://127.0.0.1:3002 \
 *      node --import tsx scripts/e2e-bc-minimal.ts   （默认 10 轮，E2E_ROUNDS 覆盖）
 *
 * prod 复核（2026-11-22 新增，E2E_KC_MODE=prod-mysql）：start --optimized + MySQL kc_bc 独立库
 * （KC_HOSTNAME=127.0.0.1:<port> 保证 issuer 与站点/脚本两侧逐字一致），全程共用同一 KC 实例、
 * 不逐轮重启；E2E_B_ROUND=1 在动作 A 轮次后追加"逐 sid 动作 B"全测段。
 * Run: E2E_KC_MODE=prod-mysql E2E_ROUNDS=4 E2E_SESSIONS_PER_ROUND=4 E2E_B_ROUND=1 ...
 */
import { execSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const ROUNDS = Number.parseInt(process.env.E2E_ROUNDS ?? "10", 10);
/** 每轮登录次数：>1 时同一 Keycloak 实例上建立多个用户会话再 kick（受控复现多会话丢投）。 */
const SESSIONS_PER_ROUND = Number.parseInt(process.env.E2E_SESSIONS_PER_ROUND ?? "1", 10);
/** KC 运行模式：dev-h2（默认，历史口径）| prod-mysql（start --optimized + MySQL kc_bc 库，prod 复核）。 */
const KC_MODE = process.env.E2E_KC_MODE?.trim() || "dev-h2";
/** prod-mysql 用独立库 kc_bc（2026-11-22 建，专用账号仅本机）；URL 走 env 传给 kc，避开 cmd 对 & 的拆分。 */
const KC_DB_URL =
  process.env.E2E_KC_DB_URL?.trim() ||
  "jdbc:mysql://127.0.0.1:3306/kc_bc?allowPublicKeyRetrieval=true&useSSL=false&serverTimezone=UTC";
const KC_DB_USER = process.env.E2E_KC_DB_USER?.trim() || "kc_bc";
const KC_DB_PASS = process.env.E2E_KC_DB_PASS?.trim() || "kc-bc-local-only-01";
/** =1 时在动作 A 轮次后追加“逐 sid 动作 B 全测段”（每 sid 独立登录、独立观测）。 */
const B_ROUND = Number.parseInt(process.env.E2E_B_ROUND ?? "0", 10);
const KEYCLOAK_PORT = Number.parseInt(process.env.E2E_KEYCLOAK_PORT ?? "8092", 10);
const KEYCLOAK_URL = `http://127.0.0.1:${KEYCLOAK_PORT}`;
const SITE_URL = process.env.E2E_SITE_URL?.trim() || "http://127.0.0.1:3002";
const REALM = "sasu";
const CLIENT_ID = "sasu-task-system";
const REDIRECT_URI = `${SITE_URL}/api/v1/auth/sso/callback`;
const INTERNAL_TOKEN = "test-internal-token-0123456789abcdef";
const BROKER_ADMIN_SECRET = "e2e-broker-admin-secret-0123456789abcdef";
const TASK_SYSTEM_SECRET = "e2e-task-system-secret-not-used";
const PASSWORD = "Passw0rd!";
const TEACHER_PHONE = "13800000051";
const MYSQL_EXE = "D:\\GYH\\tools\\mysql8\\mysql-8.0.45-winx64\\bin\\mysql.exe";
const BC_WINDOW_MS = 130_000;
const B_PROBE_MAX = 3;

interface Row {
  round: number;
  label: string;
  delayMs: number;
  sid: string;
  kickHttp: number;
  tRes: number;
  bcArrivedAt: string | null;
  jtiNew: number;
  revokedAt: string | null;
  verdict: string;
}

const rows: Row[] = [];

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

async function mysqlExec(sql: string): Promise<void> {
  await mysqlQuery(sql);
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

async function waitForPortFree(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let busy = false;
    try {
      const out = execSync(`netstat -ano | findstr ":${port}.*LISTENING"`, { stdio: ["ignore", "pipe", "ignore"] }).toString();
      busy = out.trim().length > 0;
    } catch {
      busy = false;
    }
    if (!busy) return;
    await sleep(500);
  }
  throw new Error(`port ${port} still busy`);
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
    // jbg spike client（本场景不登录，prod import 校验要求占位符全部落成合法 URL）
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

async function keycloakUserId(personId: string): Promise<string> {
  const token = await keycloakAdminToken();
  const q = await fetch(
    `${KEYCLOAK_URL}/admin/realms/${REALM}/users?username=${encodeURIComponent(personId)}&exact=true`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  const users = (await q.json()) as Array<{ id: string }>;
  if (!users.length) throw new Error(`federated user not found for ${personId}`);
  return users[0]!.id;
}

async function actionA(personId: string): Promise<number> {
  const token = await keycloakAdminToken();
  const uid = await keycloakUserId(personId);
  const r = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/users/${uid}/logout`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  return r.status;
}

async function actionB(sid: string): Promise<number> {
  const token = await keycloakAdminToken();
  const r = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/sessions/${encodeURIComponent(sid)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  return r.status;
}

async function siteSsoLogin(phone: string, password: string, jar: CookieJar): Promise<void> {
  const start = await get(`${SITE_URL}/api/v1/auth/sso/start`, jar);
  if (start.status !== 302) throw new Error(`sso/start ${start.status}`);
  const authorizeUrl = start.headers.get("location")!;
  const page = await get(authorizeUrl, jar);
  if (page.status !== 200) throw new Error(`authorize ${page.status}`);
  const action = formAction(await page.text());
  if (!action) throw new Error("login form action missing");
  const login = await postForm(action, { username: phone, password, credentialId: "" }, jar);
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

async function main(): Promise<void> {
  const kcSource = process.env.KEYCLOAK_HOME?.trim();
  if (!kcSource || !existsSync(join(kcSource, "bin", "kc.bat"))) {
    throw new Error("KEYCLOAK_HOME（私有发行包，含 bin/kc.bat）必填");
  }
  const jdk = javaHome();
  const root = join(tmpdir(), `sasu-bc-minimal-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  const keycloakHome = join(root, "keycloak");
  let h: Awaited<ReturnType<typeof harness>> | null = null;
  let app: ReturnType<typeof buildApp> | null = null;
  let kcChild: ChildProcess | null = null;

  const kcEnv: NodeJS.ProcessEnv = {
    ...process.env,
    JAVA_HOME: jdk,
    SASU_BROKER_URL: "http://127.0.0.1:18080",
    SASU_INTERNAL_API_TOKEN: INTERNAL_TOKEN,
    SASU_BROKER_ADMIN_CLIENT_SECRET: BROKER_ADMIN_SECRET,
    SASU_TASK_SYSTEM_ORIGIN: SITE_URL,
    SASU_TASK_SYSTEM_CLIENT_SECRET: TASK_SYSTEM_SECRET,
    PILOT_ORIGIN: "http://127.0.0.1:3001",
    SASU_PILOT_DEMO_CLIENT_SECRET: "unused-in-this-script",
    JBG_PILOT_ORIGIN: "http://127.0.0.1:3003",
    SASU_JBG_PILOT_CLIENT_SECRET: "unused-in-this-script",
      SASU_SITE_ADMIN_CLIENT_SECRET: "unused-in-this-script",
    // prod-mysql：全部经 env 传入（KC_DB_URL 含 &，走 CLI 会被 cmd 拆坏）；hostname 不设、
    // 只 strict=false——KC 26 hostname v2 不接受 host:port，issuer 从请求 Host 推导（与 dev
    // 同构，保证与站点/脚本两侧逐字一致）。
    ...(KC_MODE === "prod-mysql"
      ? {
          KC_DB_URL,
          KC_DB_USERNAME: KC_DB_USER,
          KC_DB_PASSWORD: KC_DB_PASS,
          KC_HOSTNAME_STRICT: "false",
          KC_HTTP_ENABLED: "true",
          KC_BOOTSTRAP_ADMIN_USERNAME: "bcadmin",
          KC_BOOTSTRAP_ADMIN_PASSWORD: "bc-admin-local-only-01",
        }
      : {}),
  };
  const kcBat = join(keycloakHome, "bin", "kc.bat");

  try {
    console.log(`BC-minimal root: ${root}`);
    cpSync(kcSource, keycloakHome, { recursive: true });
    cpSync(resolve("keycloak-spi/build/libs/sasu-keycloak-spi-0.1.0.jar"), join(keycloakHome, "providers", "sasu-keycloak-spi-0.1.0.jar"));
    rmSync(join(keycloakHome, "data"), { recursive: true, force: true });

    // prod-mysql 需先以 --db mysql 生成 optimized 构建缓存，start --optimized 才能直接起。
    const buildArgs = KC_MODE === "prod-mysql" ? ["build", "--db", "mysql"] : ["build"];
    const build = await new Promise<{ code: number; output: string }>((resolveP) => {
      const child = spawn("cmd.exe", ["/d", "/c", kcBat, ...buildArgs], {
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

    h = await harness({
      keycloakIssuer: `${KEYCLOAK_URL}/realms/${REALM}`,
      internalApiToken: INTERNAL_TOKEN,
      dingtalkEnabled: false,
    });
    const raw = await h.raw.raw();
    const personId = uuidv7();
    const personaId = uuidv7();
    await raw.query(
      `insert into person (person_id, tenant_id, phone_hash, phone_masked, phone_verified_at) values ($1, $2, $3, $4, now())`,
      [personId, TENANT_A, hashPhone(TEACHER_PHONE, PEPPER), `138****${TEACHER_PHONE.slice(-4)}`],
    );
    await raw.query(`insert into persona (persona_id, person_id, tenant_id, type) values ($1, $2, $3, 'staff')`, [personaId, personId, TENANT_A]);
    await raw.query(`insert into credential (person_id, tenant_id, password_hash) values ($1, $2, $3)`, [personId, TENANT_A, await hashPassword(PASSWORD)]);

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
    await app.listen({ host: "127.0.0.1", port: 18080 });
    await waitFor("http://127.0.0.1:18080/me", 10_000);

    // 站点：sso_access 引导行（独立库，teacher only）
    await mysqlExec(
      `INSERT INTO sasu_bc.sso_access (person_id, role, status, note) VALUES ('${personId}', 'TEACHER', 'ACTIVE', 'bc-minimal')`,
    );

    const renderedRealmPath = join(root, "sasu-realm.rendered.json");
    writeFileSync(renderedRealmPath, renderRealm(resolve("keycloak/realm/sasu-realm.json"), kcEnv), "utf8");

    const startKc = async (logFile: string): Promise<void> => {
      const pid = javaPidOnPort(KEYCLOAK_PORT);
      if (pid) {
        execSync(`taskkill /F /PID ${pid}`, { stdio: "ignore" });
      }
      if (kcChild) {
        kcChild.kill();
        kcChild = null;
      }
      await waitForPortFree(KEYCLOAK_PORT, 20_000);
      if (KC_MODE === "prod-mysql") {
        // prod：不删 data（存储在 kc_bc 库），realm 只导入一次，--optimized 直接起。
        mkdirSync(join(keycloakHome, "data", "import"), { recursive: true });
        cpSync(renderedRealmPath, join(keycloakHome, "data", "import", "sasu-realm.json"));
        kcChild = spawn("cmd.exe", [
          "/d", "/c", kcBat, "start", "--optimized", `--http-port=${KEYCLOAK_PORT}`,
          "--import-realm", "--log=file", `--log-file=${logFile}`,
        ], { cwd: keycloakHome, env: { ...kcEnv, KC_LOG_LEVEL: "org.keycloak.protocol:DEBUG" }, windowsHide: true, stdio: ["ignore", "ignore", "ignore"] });
      } else {
        // dev：每轮全新 H2。
        rmSync(join(keycloakHome, "data"), { recursive: true, force: true });
        mkdirSync(join(keycloakHome, "data", "import"), { recursive: true });
        cpSync(renderedRealmPath, join(keycloakHome, "data", "import", "sasu-realm.json"));
        kcChild = spawn("cmd.exe", [
          "/d", "/c", kcBat, "start-dev", `--http-port=${KEYCLOAK_PORT}`, "--hostname-strict=false",
          "--import-realm", "--log=file", `--log-file=${logFile}`,
        ], { cwd: keycloakHome, env: { ...kcEnv, KC_LOG_LEVEL: "org.keycloak.protocol:DEBUG" }, windowsHide: true, stdio: ["ignore", "ignore", "ignore"] });
      }
      await waitFor(`${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration`, 180_000);
    };

    // prod-mysql：整个矩阵共用同一个 KC 实例（生产形态：服务持续运行、不逐轮重启）。
    if (KC_MODE === "prod-mysql") {
      await startKc(join(root, "kc-prod.log"));
    }

    for (let round = 1; round <= ROUNDS; round += 1) {
      const delayMs = round % 2 === 0 ? 300 : 6000;
      // ---- dev-h2：每轮全新 H2：停旧实例 → 清 data → 放入 realm → 重启；prod 跳过 ----
      if (KC_MODE !== "prod-mysql") {
        await startKc(join(root, `bc-round-${round}.log`));
      }

      // ---- 登录 SESSIONS_PER_ROUND 次（默认 1；>1 为多会话受控变体）----
      const jars: CookieJar[] = [];
      const sids: string[] = [];
      for (let si = 0; si < SESSIONS_PER_ROUND; si += 1) {
        const jar = new CookieJar();
        await siteSsoLogin(TEACHER_PHONE, PASSWORD, jar);
        const me = await siteMe(jar);
        if (me !== 200) throw new Error(`round ${round} session ${si}: login me=${me}`);
        const sid = (
          await mysqlQuery(`SELECT sid FROM sasu_bc.sso_sessions WHERE revoked_at IS NULL ORDER BY id DESC LIMIT 1`)
        ).split("\t")[0]!;
        jars.push(jar);
        sids.push(sid);
      }
      const sid = sids[sids.length - 1]!;

      // ---- 动作 A ----
      if (delayMs > 0) await sleep(delayMs);
      const t0 = Date.now();
      const kickHttp = await actionA(personId);
      // 每个会话独立观测 401 时刻（多会话时逐 jar 记录）
      const tResList: number[] = jars.map(() => -1);
      for (let i = 0; i < BC_WINDOW_MS / 250; i += 1) {
        for (let si = 0; si < jars.length; si += 1) {
          if (tResList[si]! >= 0) continue;
          const st = await siteMe(jars[si]!);
          if (st === 401 || st === 403) tResList[si] = (Date.now() - t0) / 1000;
        }
        if (tResList.every((t) => t >= 0)) break;
        await sleep(250);
      }
      const sessionRow = await mysqlQuery(
        `SELECT IFNULL(DATE_FORMAT(revoked_at,'%H:%i:%s.%f'),'NULL') FROM sasu_bc.sso_sessions WHERE sid='${sid}'`,
      );
      const revokedAt = sessionRow === "NULL" ? null : sessionRow;
      const revokedAll = await mysqlQuery(
        `SELECT CONCAT(SUM(revoked_at IS NOT NULL), '/', COUNT(*)) FROM sasu_bc.sso_sessions WHERE sid IN (${sids.map((s) => `'${s}'`).join(",")})`,
      );
      const jtiNew = Number.parseInt(
        await mysqlQuery(`SELECT COUNT(*) FROM sasu_bc.sso_logout_jtis WHERE created_at > FROM_UNIXTIME(${Math.floor(t0 / 1000)})`),
        10,
      );
      const bcArrivedAt =
        jtiNew > 0
          ? (await mysqlQuery(`SELECT DATE_FORMAT(MIN(created_at),'%H:%i:%s.%f') FROM sasu_bc.sso_logout_jtis WHERE created_at > FROM_UNIXTIME(${Math.floor(t0 / 1000)})`))
          : null;
      const tRes = Math.max(...tResList);
      const allPass = tResList.every((t) => t >= 0 && t <= 5);
      const verdict = allPass ? "PASS" : jtiNew === 0 ? "ANOMALY(BC-missing)" : tResList.some((t) => t < 0) ? "ANOMALY(partial-BC)" : "FAIL";
      rows.push({ round, label: `A${round}`, delayMs, sid, kickHttp, tRes: Math.round(tRes * 100) / 100, bcArrivedAt, jtiNew, revokedAt, verdict });
      console.log(
        `R${round} delay=${delayMs} kick=${kickHttp} sessions=${sids.length} tRes=[${tResList.map((t) => (t < 0 ? ">130s" : `${t.toFixed(2)}s`)).join(",")}] bc=${bcArrivedAt ?? "none"} jti=${jtiNew} revoked=${revokedAll} => ${verdict}`,
      );

      // ---- 异常轮：动作 B 对照（最多 3 次）----
      const anomalies = rows.filter((r) => r.verdict !== "PASS").length;
      if (verdict !== "PASS" && anomalies <= B_PROBE_MAX) {
        const jar2 = new CookieJar();
        await siteSsoLogin(TEACHER_PHONE, PASSWORD, jar2);
        const sid2 = (await mysqlQuery(`SELECT sid FROM sasu_bc.sso_sessions WHERE revoked_at IS NULL ORDER BY id DESC LIMIT 1`)).split("\t")[0]!;
        const t0b = Date.now();
        const kickB = await actionB(sid2);
        let tResB = -1;
        for (let i = 0; i < BC_WINDOW_MS / 250; i += 1) {
          const st = await siteMe(jar2);
          if (st === 401 || st === 403) {
            tResB = (Date.now() - t0b) / 1000;
            break;
          }
          await sleep(250);
        }
        const revokedB = await mysqlQuery(`SELECT IFNULL(DATE_FORMAT(revoked_at,'%H:%i:%s.%f'),'NULL') FROM sasu_bc.sso_sessions WHERE sid='${sid2}'`);
        const jtiB = Number.parseInt(
          await mysqlQuery(`SELECT COUNT(*) FROM sasu_bc.sso_logout_jtis WHERE created_at > FROM_UNIXTIME(${Math.floor(t0b / 1000)})`),
          10,
        );
        console.log(
          `R${round}B delay=0 kick=${kickB} sid=${sid2.slice(0, 8)} tRes=${tResB < 0 ? ">130s" : `${tResB.toFixed(2)}s`} jti=${jtiB} revoked=${revokedB} => ${tResB >= 0 && tResB <= 5 ? "PASS" : "ANOMALY"}`,
        );
      }
    }

    // ---- 逐 sid 动作 B 全测段（E2E_B_ROUND=1）：每个 sid 独立登录、独立观测，不做 A 对照 ----
    if (B_ROUND === 1) {
      const jars: CookieJar[] = [];
      const sids: string[] = [];
      for (let si = 0; si < SESSIONS_PER_ROUND; si += 1) {
        const jar = new CookieJar();
        await siteSsoLogin(TEACHER_PHONE, PASSWORD, jar);
        if ((await siteMe(jar)) !== 200) throw new Error(`B session ${si}: me != 200`);
        const sid = (
          await mysqlQuery(`SELECT sid FROM sasu_bc.sso_sessions WHERE revoked_at IS NULL ORDER BY id DESC LIMIT 1`)
        ).split("\t")[0]!;
        jars.push(jar);
        sids.push(sid);
      }
      for (let si = 0; si < sids.length; si += 1) {
        await sleep(300);
        const t0 = Date.now();
        const kick = await actionB(sids[si]!);
        let tRes = -1;
        for (let i = 0; i < BC_WINDOW_MS / 250; i += 1) {
          const st = await siteMe(jars[si]!);
          if (st === 401 || st === 403) {
            tRes = (Date.now() - t0) / 1000;
            break;
          }
          await sleep(250);
        }
        const jtiNew = Number.parseInt(
          await mysqlQuery(`SELECT COUNT(*) FROM sasu_bc.sso_logout_jtis WHERE created_at > FROM_UNIXTIME(${Math.floor(t0 / 1000)})`),
          10,
        );
        const bcArrivedAt =
          jtiNew > 0
            ? (await mysqlQuery(`SELECT DATE_FORMAT(MIN(created_at),'%H:%i:%s.%f') FROM sasu_bc.sso_logout_jtis WHERE created_at > FROM_UNIXTIME(${Math.floor(t0 / 1000)})`))
            : null;
        const verdict = tRes >= 0 && tRes <= 5 ? "PASS" : jtiNew === 0 ? "ANOMALY(BC-missing)" : "FAIL";
        rows.push({ round: 0, label: `B${si + 1}`, delayMs: 300, sid: sids[si]!, kickHttp: kick, tRes: Math.round(tRes * 100) / 100, bcArrivedAt, jtiNew, revokedAt: null, verdict });
        console.log(
          `B#${si + 1} kick=${kick} sid=${sids[si]!.slice(0, 8)} tRes=${tRes < 0 ? ">130s" : `${tRes.toFixed(2)}s`} bc=${bcArrivedAt ?? "none"} jti=${jtiNew} => ${verdict}`,
        );
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.stack : error);
    process.exitCode = 1;
  } finally {
    const pid = javaPidOnPort(KEYCLOAK_PORT);
    if (pid) {
      execSync(`taskkill /F /PID ${pid}`, { stdio: "ignore" });
    }
    if (kcChild) kcChild.kill();
    await app?.close().catch(() => undefined);
    if (h) await (await h.raw.raw()).close().catch(() => undefined);
    console.log(`artifacts: ${root}`);
  }

  console.log("\n| 轮 | kick延迟 | kick | T_res(s) | BC到达 | 新jti | 撤销时刻 | 判定 |");
  console.log("|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    console.log(`| ${r.label} | ${r.delayMs}ms | ${r.kickHttp} | ${r.tRes < 0 ? ">130" : r.tRes} | ${r.bcArrivedAt ?? "无"} | ${r.jtiNew} | ${r.revokedAt ?? "null"} | ${r.verdict} |`);
  }
  const pass = rows.filter((r) => r.verdict === "PASS").length;
  console.log(`\nBC-minimal: ${pass}/${rows.length} PASS`);
}

void main();
