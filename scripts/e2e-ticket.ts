/**
 * Real Keycloak + H2 end-to-end check for the one-time login ticket flow.
 *
 * This is intentionally outside `npm test`:
 * - it starts a PGlite-backed broker on 127.0.0.1:18080;
 * - it copies the local Keycloak 26.0.7 distribution into a temp directory;
 * - it imports keycloak/realm/sasu-realm.json and starts Keycloak on 127.0.0.1:8081.
 *
 * Run: npm run e2e:ticket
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
import { harness, type TestHarness } from "../tests/helpers.ts";
import { PEPPER, TENANT_A } from "../tests/support/fixtures.ts";
import { buildApp } from "../src/http/appFactory.ts";
import { LoginTicketService } from "../src/service/loginTicketService.ts";
import { uuidv7 } from "../src/domain/uuidv7.ts";
import { hashPhone } from "../src/domain/phone.ts";
import { hashPassword } from "../src/domain/password.ts";

const BROKER_PORT = 18080;
const KEYCLOAK_PORT = 8081;
const BROKER_URL = `http://127.0.0.1:${BROKER_PORT}`;
const KEYCLOAK_URL = `http://127.0.0.1:${KEYCLOAK_PORT}`;
const REALM = "sasu";
const CLIENT_ID = "sasu-portal";
const REDIRECT_URI = "http://127.0.0.1:5173/cb";
const INTERNAL_TOKEN = "test-internal-token-0123456789abcdef";
const PASSWORD = "Passw0rd!";
const E2E_SINGLE_TEACHER_PHONE = "13800000006";

const results: Array<{
  name: string;
  expected: string;
  actual: string;
  pass: boolean;
}> = [];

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
  throw new Error(
    "Keycloak 26.0.7 not found. Set KEYCLOAK_HOME to the directory containing bin/kc.bat.",
  );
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
  throw new Error("JDK 17 not found. Set JAVA_HOME to the JDK 17 directory.");
}

async function waitFor(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
    } catch {
      // Not listening yet.
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function get(url: string, cookieJar: CookieJar): Promise<Response> {
  return fetch(url, {
    redirect: "manual",
    headers: cookieJar.header(),
  }).then((response) => {
    cookieJar.capture(response);
    return response;
  });
}

async function post(
  url: string,
  form: Record<string, string>,
  cookieJar: CookieJar,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: {
      ...cookieJar.header(),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(form),
  }).then((response) => {
    cookieJar.capture(response);
    return response;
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
    return {
      cookie: [...this.values.entries()].map(([name, value]) => `${name}=${value}`).join("; "),
    };
  }
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function authorizeUrl(ticket: string | null, challenge: string): string {
  const url = new URL(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/auth`);
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid");
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("code_challenge", challenge);
  if (ticket) url.searchParams.set("sasu_ticket", ticket);
  return url.toString();
}

function formAction(html: string): string | null {
  const match = html.match(/<form[^>]*action="([^"]+)"/i);
  return match ? match[1]!.replaceAll("&amp;", "&") : null;
}

function htmlText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function personaIds(html: string): string[] {
  return [...html.matchAll(/name="personaId"\s+value="([^"]+)"/gi)].map((m) => m[1]!);
}

function studentIds(html: string): string[] {
  return [...html.matchAll(/name="studentId"\s+value="([^"]+)"/gi)]
    .map((m) => m[1]!)
    .filter(Boolean);
}

function locationHeader(response: Response): string | null {
  return response.headers.get("location");
}

async function readBody(response: Response): Promise<string> {
  return response.text();
}

async function exchangeCode(code: string, verifier: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code,
      code_verifier: verifier,
    }),
  });
  const text = await response.text();
  if (response.status !== 200) {
    throw new Error(`token exchange failed: ${response.status} ${text}`);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

function decodePayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split(".");
  if (parts.length < 2) throw new Error("not a JWT");
  return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
}

async function seedSingleTeacher(
  h: TestHarness,
): Promise<{ personId: string; personaId: string; phone: string }> {
  const personId = uuidv7();
  const personaId = uuidv7();
  const raw = await h.raw.raw();
  await raw.query(
    `insert into person
       (person_id, tenant_id, phone_hash, phone_masked, phone_verified_at)
     values ($1, $2, $3, $4, now())`,
    [
      personId,
      TENANT_A,
      hashPhone(E2E_SINGLE_TEACHER_PHONE, PEPPER),
      `138****${E2E_SINGLE_TEACHER_PHONE.slice(-4)}`,
    ],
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
  return { personId, personaId, phone: E2E_SINGLE_TEACHER_PHONE };
}

async function followToCode(
  response: Response,
  jar: CookieJar,
): Promise<{ response: Response; code: string | null; location: string | null }> {
  let current = response;
  let location = locationHeader(current);
  for (let i = 0; i < 4; i += 1) {
    if (location?.startsWith(REDIRECT_URI)) {
      return {
        response: current,
        code: new URL(location).searchParams.get("code"),
        location,
      };
    }
    if (current.status !== 302 || !location) {
      return { response: current, code: null, location };
    }
    current = await get(location, jar);
    location = locationHeader(current);
  }
  return { response: current, code: null, location };
}

interface ProcessHandle {
  child: ChildProcess;
  log: () => string;
  stop: () => Promise<void>;
}

function startProcess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    logFile: string;
  },
): ProcessHandle {
  let text = "";
  const append = (chunk: Buffer) => {
    const value = chunk.toString("utf8");
    text += value;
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
      // Best-effort diagnostics only.
    }
  });
  return {
    child,
    log: () => text,
    async stop() {
      if (child.exitCode !== null) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return;
      }
      child.kill();
      await Promise.race([
        new Promise<void>((resolve) => child.once("exit", () => resolve())),
        sleep(10_000).then(() => undefined),
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 500));
    },
  };
}

function runOnce(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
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
    child.once("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

async function main(): Promise<void> {
  const keycloakSource = locateKeycloak();
  const jdk = javaHome();
  const root = mkdtempSync(join(tmpdir(), "sasu-e2e-"));
  const keycloakHome = join(root, "keycloak");
  const keycloakLog = join(root, "keycloak.log");
  const importLog = join(root, "keycloak-import.log");
  let failed: Error | null = null;
  let keycloakProcess: ProcessHandle | null = null;
  let h: TestHarness | null = null;
  let app: ReturnType<typeof buildApp> | null = null;
  const ticketSamples: string[] = [];

  try {
    console.log(`E2E temp root: ${root}`);
    cpSync(keycloakSource, keycloakHome, { recursive: true });
    const sourceJar = resolve("keycloak-spi/build/libs/sasu-keycloak-spi-0.1.0.jar");
    const realmFile = resolve("keycloak/realm/sasu-realm.json");
    if (!existsSync(sourceJar)) {
      throw new Error(`missing ${sourceJar}; run the keycloak-spi jar task first`);
    }
    cpSync(sourceJar, join(keycloakHome, "providers", "sasu-keycloak-spi-0.1.0.jar"));
    rmSync(join(keycloakHome, "data"), { recursive: true, force: true });

    h = await harness({
      keycloakIssuer: `${KEYCLOAK_URL}/realms/${REALM}`,
      internalApiToken: INTERNAL_TOKEN,
      dingtalkEnabled: false,
    });
    const singleTeacher = await seedSingleTeacher(h);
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
      SASU_BROKER_ADMIN_CLIENT_SECRET: "e2e-not-used-for-login",
      SASU_TASK_SYSTEM_ORIGIN: "http://localhost:5173",
      SASU_TASK_SYSTEM_CLIENT_SECRET: "e2e-task-system-secret-not-used",
      PILOT_ORIGIN: "http://127.0.0.1:3001",
      SASU_PILOT_DEMO_CLIENT_SECRET: "unused-in-this-script",
      JBG_PILOT_ORIGIN: "http://127.0.0.1:3003",
      SASU_JBG_PILOT_CLIENT_SECRET: "unused-in-this-script",
      SASU_SITE_ADMIN_CLIENT_SECRET: "unused-in-this-script",
    };
    const kcBat = join(keycloakHome, "bin", "kc.bat");

    const build = await runOnce("cmd.exe", ["/d", "/c", kcBat, "build"], {
      cwd: keycloakHome,
      env: kcEnv,
    });
    writeFileSync(join(root, "keycloak-build.log"), build.output, "utf8");
    if (build.code !== 0) {
      throw new Error(`Keycloak build failed (${build.code}): ${build.output.slice(-4000)}`);
    }

    const renderedRealm = join(root, "sasu-realm.rendered.json");
    writeFileSync(renderedRealm, renderRealm(realmFile, kcEnv), "utf8");
    const imported = await runOnce(
      "cmd.exe",
      ["/d", "/c", kcBat, "import", "--file", renderedRealm, "--optimized"],
      { cwd: keycloakHome, env: kcEnv },
    );
    writeFileSync(importLog, imported.output, "utf8");
    if (imported.code !== 0) {
      throw new Error(`Keycloak import failed (${imported.code}): ${imported.output.slice(-4000)}`);
    }

    keycloakProcess = startProcess(
      "cmd.exe",
      [
        "/d",
        "/c",
        kcBat,
        "start-dev",
        `--http-port=${KEYCLOAK_PORT}`,
        "--hostname-strict=false",
        "--optimized",
      ],
      { cwd: keycloakHome, env: kcEnv, logFile: keycloakLog },
    );
    await waitFor(`${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration`, 120_000);

    const teacherTicket = (
      await loginTickets.issue({
        sourceSystem: "dingtalk",
        personId: singleTeacher.personId,
        meta: h.meta,
      })
    ).ticket;
    ticketSamples.push(teacherTicket);

    {
      const jar = new CookieJar();
      const pk = pkce();
      const response = await get(authorizeUrl(teacherTicket, pk.challenge), jar);
      const location = locationHeader(response);
      let actual = `${response.status} ${location ?? ""}`;
      if (response.status === 200) {
        const html = await readBody(response);
        const raw = await h.raw.raw();
        const ticketRows = await raw.query<{ used_at: Date | null; expires_at: Date }>(
          `select used_at, expires_at from login_ticket where ticket_hash = $1`,
          [createHash("sha256").update(teacherTicket).digest("hex")],
        );
        const outcome = htmlText(html).slice(0, 180);
        actual += ` ticket_consumed=${ticketRows.rows[0]?.used_at !== null} page="${outcome}"`;
      }
      record(
        "正向：单 persona 教师凭 ticket 完成认证",
        "302 到 redirect_uri 且带 code",
        actual,
        response.status === 302 && location?.startsWith(REDIRECT_URI) === true,
      );
      if (!location) throw new Error("missing redirect location");
      const code = new URL(location).searchParams.get("code");
      if (!code) throw new Error("missing authorization code");
      const tokens = await exchangeCode(code, pk.verifier);
      const access = decodePayload(String(tokens.access_token));
      record(
        "正向：sub == person_id",
        singleTeacher.personId,
        String(access.sub),
        access.sub === singleTeacher.personId,
      );
      record(
        "正向：active_persona == staff",
        "staff",
        String(access.active_persona),
        access.active_persona === "staff",
      );
      record(
        "正向：非 guardian 无 current_student_id",
        "undefined",
        String(access.current_student_id),
        access.current_student_id === undefined,
      );
    }

    {
      const jar = new CookieJar();
      const pk = pkce();
      const response = await get(authorizeUrl(teacherTicket, pk.challenge), jar);
      const location = locationHeader(response);
      const body = location ? "" : htmlText(await readBody(response));
      record(
        "重放：同一 ticket 第二次使用不签发 code",
        "200 登录页 / 不进 redirect_uri",
        `${response.status} ${location ?? body.slice(0, 80)}`,
        response.status === 200 && !location?.includes("code="),
      );
    }

    {
      const pk = pkce();
      const ticket = (
        await loginTickets.issue({
          sourceSystem: "dingtalk",
          personId: singleTeacher.personId,
          meta: h.meta,
        })
      ).ticket;
      ticketSamples.push(ticket);
      const raw = await h.raw.raw();
      await raw.query(
        `update login_ticket
            set created_at = now() - interval '61 seconds',
                expires_at = now() - interval '1 second'
          where ticket_hash = $1`,
        [createHash("sha256").update(ticket).digest("hex")],
      );
      const jar = new CookieJar();
      const response = await get(authorizeUrl(ticket, pk.challenge), jar);
      const location = locationHeader(response);
      record(
        "过期：过期 ticket 不签发 code",
        "200 登录页 / 不进 redirect_uri",
        `${response.status} ${location ?? ""}`,
        response.status === 200 && !location?.includes("code="),
      );
    }

    {
      const jar = new CookieJar();
      const pk = pkce();
      const page = await get(authorizeUrl(null, pk.challenge), jar);
      const html = await readBody(page);
      const action = formAction(html);
      record(
        "无票：返回普通登录页",
        "200 + 登录表单",
        `${page.status} action=${action ?? "none"}`,
        page.status === 200 && action !== null,
      );
      if (!action) throw new Error("login form action missing");
      const login = await post(
        action,
        { username: singleTeacher.phone, password: PASSWORD, credentialId: "" },
        jar,
      );
      const final = await followToCode(login, jar);
      record(
        "无票：教师手机号+密码完成普通登录",
        "最终 302 到 redirect_uri 且带 code",
        `${login.status} -> ${final.response.status} ${final.location ?? ""}`,
        final.code !== null,
      );
      if (final.code) {
        const tokens = await exchangeCode(final.code, pk.verifier);
        const access = decodePayload(String(tokens.access_token));
        record(
          "无票：密码登录 token 仍为 Keycloak 签发且 sub 正确",
          singleTeacher.personId,
          String(access.sub),
          access.sub === singleTeacher.personId,
        );
      }
    }

    {
      const pk = pkce();
      const ticket = (
        await loginTickets.issue({
          sourceSystem: "dingtalk",
          personId: h.seed.ids.teacherPerson,
          meta: h.meta,
        })
      ).ticket;
      ticketSamples.push(ticket);
      {
        const controlJar = new CookieJar();
        const control = await get(authorizeUrl(null, pk.challenge), controlJar);
        const controlHtml = await readBody(control);
        const controlAction = formAction(controlHtml);
        if (controlAction) {
          const password = await post(
            controlAction,
            { username: h.seed.ids.teacherPerson, password: PASSWORD, credentialId: "" },
            controlJar,
          );
          const passwordHtml = await readBody(password);
          const passwordForm = formAction(passwordHtml);
          const passwordPersonas = personaIds(passwordHtml);
          record(
            "对照：同一教师密码登录触发 persona 表单",
            "200 + 两个 persona",
            `${password.status} personas=${passwordPersonas.length}`,
            password.status === 200 && passwordPersonas.length === 2,
          );
          if (passwordForm && passwordPersonas.length === 2) {
            await post(passwordForm, { personaId: passwordPersonas[0]!, studentId: "" }, controlJar);
          }
        }
      }
      const jar = new CookieJar();
      const page = await get(authorizeUrl(ticket, pk.challenge), jar);
      const html = await readBody(page);
      const action = formAction(html);
      const personas = personaIds(html);
      const location = locationHeader(page);
      const raw = await h.raw.raw();
      const ticketRows = await raw.query<{ used_at: Date | null; expires_at: Date }>(
        `select used_at, expires_at from login_ticket where ticket_hash = $1`,
        [createHash("sha256").update(ticket).digest("hex")],
      );
      const detail = `${page.status} location=${location ?? "none"} personas=${
        personas.length
      } ticket_consumed=${ticketRows.rows[0]?.used_at !== null}`;
      if (page.status === 302 && location) {
        const code = new URL(location).searchParams.get("code");
        if (code) {
          const tokens = await exchangeCode(code, pk.verifier);
          await fetch(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/logout`, {
            method: "POST",
            headers: {
              ...jar.header(),
              "content-type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              client_id: CLIENT_ID,
              refresh_token: String(tokens.refresh_token),
            }),
          });
        }
      }
      record(
        "多身份：教师兼家长进入 persona 选择页",
        "200 + 两个 persona 选项",
        detail,
        page.status === 200 && action !== null && personas.length === 2,
      );
      if (action && personas.length === 2) {
        const staff = personas[0]!;
        const choice = await post(action, { personaId: staff, studentId: "" }, jar);
        const choiceResult = await followToCode(choice, jar);
        record(
          "多身份：提交 staff 后签发 code",
          "302 到 redirect_uri 且带 code",
          `${choice.status} ${choiceResult.location ?? ""}`,
          choiceResult.code !== null,
        );
        if (choiceResult.code) {
          const tokens = await exchangeCode(choiceResult.code, pk.verifier);
          const access = decodePayload(String(tokens.access_token));
          record(
            "多身份：所选身份写入 token",
            "staff + 无 current_student_id",
            `${String(access.active_persona)} ${String(access.current_student_id)}`,
            access.active_persona === "staff" && access.current_student_id === undefined,
          );
        }
      }
    }

    {
      const ticket = (
        await loginTickets.issue({
          sourceSystem: "dingtalk",
          personId: h.seed.ids.teacherPerson,
          meta: h.meta,
        })
      ).ticket;
      ticketSamples.push(ticket);
      const jar = new CookieJar();
      const pk = pkce();
      const page = await get(authorizeUrl(ticket, pk.challenge), jar);
      const html = await readBody(page);
      const action = formAction(html);
      const personas = personaIds(html);
      if (action && personas.length === 2) {
        const guardian = personas[1]!;
        const choice = await post(action, { personaId: guardian, studentId: "" }, jar);
        const choiceHtml = await readBody(choice);
        const childAction = formAction(choiceHtml);
        const children = studentIds(choiceHtml);
        record(
          "家长身份：选择 guardian 后继续或进入孩子选择",
          "200 孩子表单，或直接 302（单孩子自动完成）",
          `${choice.status} children=${children.length}`,
          choice.status === 302 || (choice.status === 200 && childAction !== null),
        );
        if (choice.status === 302) {
          const choiceResult = await followToCode(choice, jar);
          if (choiceResult.code) {
            const tokens = await exchangeCode(choiceResult.code, pk.verifier);
            const access = decodePayload(String(tokens.access_token));
            record(
              "家长身份：单孩子自动写入 guardian + current_student_id",
              `guardian + ${h.seed.ids.child3}`,
              `${String(access.active_persona)} + ${String(access.current_student_id)}`,
              access.active_persona === "guardian" &&
                access.current_student_id === h.seed.ids.child3,
            );
          }
        } else if (childAction && children.length > 0) {
          const child = children[0]!;
          const final = await post(childAction, { personaId: guardian, studentId: child }, jar);
          const finalLocation = locationHeader(final);
          record(
            "家长身份：选择孩子后签发 code",
            "302 到 redirect_uri 且带 code",
            `${final.status} ${finalLocation ?? ""}`,
            final.status === 302 && finalLocation?.startsWith(REDIRECT_URI) === true,
          );
          if (finalLocation) {
            const code = new URL(finalLocation).searchParams.get("code");
            if (!code) throw new Error("missing code after child choice");
            const tokens = await exchangeCode(code, pk.verifier);
            const access = decodePayload(String(tokens.access_token));
            record(
              "家长身份：guardian + current_student_id 写入 token",
              `guardian + ${child}`,
              `${String(access.active_persona)} + ${String(access.current_student_id)}`,
              access.active_persona === "guardian" && access.current_student_id === child,
            );
          }
        }
      }
    }

    const fileLog = existsSync(keycloakLog) ? readFileSync(keycloakLog, "utf8") : "";
    const logs = `${keycloakProcess.log()}\n${fileLog}`;
    const leaked = ticketSamples.filter((ticket) => logs.includes(ticket));
    record(
      "日志：Keycloak 控制台不打印 sasu_ticket 明文",
      "0 次",
      `${leaked.length} 次`,
      leaked.length === 0,
    );
  } catch (error) {
    failed = error instanceof Error ? error : new Error(String(error));
    throw failed;
  } finally {
    await app?.close().catch(() => undefined);
    await keycloakProcess?.stop().catch(() => undefined);
    if (h) await (await h.raw.raw()).close().catch(() => undefined);
    if (!failed && results.every((result) => result.pass)) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        console.log("E2E temp directory removed");
      } catch {
        console.warn(`E2E passed, but temp cleanup was blocked (safe to delete): ${root}`);
      }
    } else {
      console.log(`E2E artifacts kept for diagnosis: ${root}`);
    }
  }
}

main()
  .then(() => {
    const failedRows = results.filter((result) => !result.pass);
    console.log("\n| 用例 | 期望 | 实际 | 结论 |");
    console.log("|---|---|---|---|");
    for (const result of results) {
      const actual = result.actual.replaceAll("|", "\\|");
      const expected = result.expected.replaceAll("|", "\\|");
      console.log(`| ${result.name} | ${expected} | ${actual} | ${result.pass ? "PASS" : "FAIL"} |`);
    }
    console.log(`\nE2E: ${results.length - failedRows.length}/${results.length} passed`);
    process.exit(failedRows.length === 0 ? 0 : 1);
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
  });
