import { GuardedDatabase } from "../src/store/db.ts";
import { newId } from "../src/store/db.ts";
import { PGliteDatabase } from "./support/pglite.ts";
import { PEPPER, seed, TENANT_A, type SeedResult } from "./support/fixtures.ts";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { RateLimiter } from "../src/service/rateLimiter.ts";
import { IdentityDirectory } from "../src/service/identityDirectory.ts";
import { LogoutService } from "../src/service/logoutService.ts";
import { ClaimBatchService } from "../src/service/claimBatchService.ts";
import { PhoneChangeService } from "../src/service/phoneChangeService.ts";
import { StudentLoginService } from "../src/service/studentLoginService.ts";
import { KeycloakTokenVerifier } from "../src/keycloak/tokenVerifier.ts";
import type { KeycloakSessionAdmin } from "../src/keycloak/adminClient.ts";
import type { PersonaType } from "../src/domain/persona.ts";
import { createTestKeycloak, type TestKeycloak } from "./support/keycloak.ts";

export interface TestKeycloakAdmin extends KeycloakSessionAdmin {
  calls: Array<
    | { action: "terminateSession"; personId: string; sid: string }
    | { action: "terminateAllSessions"; personId: string }
    | { action: "terminateAllRealmSessions" }
  >;
}

export interface TestHarness {
  raw: PGliteDatabase;
  guarded: GuardedDatabase;
  config: AppConfig;
  directory: IdentityDirectory;
  logout: LogoutService;
  claimBatches: ClaimBatchService;
  phoneChanges: PhoneChangeService;
  studentLogins: StudentLoginService;
  verifier: KeycloakTokenVerifier;
  keycloakAdmin: TestKeycloakAdmin;
  keycloak: TestKeycloak;
  limiter: RateLimiter;
  seed: SeedResult;
  meta: { sourceIp: string; userAgent: string };
  issueToken(input: {
    sub: string;
    personaId: string;
    activePersona: PersonaType;
    currentStudentId: string | null;
    sid?: string;
    authEpoch?: number;
    now?: number;
    expiresInSeconds?: number;
  }): Promise<string>;
}

export async function harness(overrides: Partial<AppConfig> = {}): Promise<TestHarness> {
  const raw = await PGliteDatabase.create();
  const seeded = await seed(await raw.raw());
  const config: AppConfig = {
    ...loadConfig({
      NODE_ENV: "test",
      PHONE_HASH_PEPPER: PEPPER,
      KEYCLOAK_ISSUER: "https://sso.test.invalid/realms/sasu",
      KEYCLOAK_AUDIENCE: "sasu-portal",
      INTERNAL_API_TOKEN: "test-internal-token-0123456789abcdef",
    }),
    tenantId: TENANT_A,
    accessTokenTtlSeconds: 300,
    ...overrides,
  };
  const guarded = new GuardedDatabase(raw, config.databaseRole);
  const limiter = new RateLimiter();
  const keycloak = await createTestKeycloak({
    issuer: config.keycloakIssuer,
    audience: config.keycloakAudience,
  });
  const verifier = new KeycloakTokenVerifier({
    issuer: config.keycloakIssuer,
    audience: config.keycloakAudience,
    jwks: keycloak.jwks,
    maxAccessTokenTtlSeconds: config.accessTokenTtlSeconds,
  });
  const directory = new IdentityDirectory({ db: guarded, config, limiter });
  const keycloakAdmin: TestKeycloakAdmin = {
    calls: [],
    async terminateSession(personId, sid) {
      this.calls.push({ action: "terminateSession", personId, sid });
    },
    async terminateAllSessions(personId) {
      this.calls.push({ action: "terminateAllSessions", personId });
    },
    async terminateAllRealmSessions() {
      this.calls.push({ action: "terminateAllRealmSessions" });
    },
  };
  const logout = new LogoutService({
    db: guarded,
    verifier,
    keycloak: keycloakAdmin,
    tenantId: config.tenantId,
    accessTokenTtlSeconds: config.accessTokenTtlSeconds,
  });
  const studentLogins = new StudentLoginService({ db: guarded, config, limiter });
  return {
    raw,
    guarded,
    config,
    directory,
    logout,
    claimBatches: new ClaimBatchService({ db: guarded, config }),
    studentLogins,
    phoneChanges: new PhoneChangeService({ db: guarded, config, studentLogins }),
    verifier,
    keycloakAdmin,
    keycloak,
    limiter,
    seed: seeded,
    meta: { sourceIp: "203.0.113.10", userAgent: "test-harness" },
    issueToken(input) {
      return keycloak.sign({
        sub: input.sub,
        tenantId: config.tenantId,
        personaId: input.personaId,
        activePersona: input.activePersona,
        currentStudentId: input.currentStudentId,
        sid: input.sid ?? newId(),
        authEpoch: input.authEpoch ?? 1,
        now: input.now,
        expiresInSeconds: input.expiresInSeconds,
      });
    },
  };
}
