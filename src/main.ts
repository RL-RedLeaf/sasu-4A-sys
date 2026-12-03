import { loadConfig } from "./config.ts";
import { GuardedDatabase } from "./store/db.ts";
import { PgDatabase } from "./store/pgDatabase.ts";
import { RateLimiter } from "./service/rateLimiter.ts";
import { IdentityDirectory } from "./service/identityDirectory.ts";
import { LogoutService } from "./service/logoutService.ts";
import { LoginTicketService } from "./service/loginTicketService.ts";
import { ClaimBatchService } from "./service/claimBatchService.ts";
import { PhoneChangeService } from "./service/phoneChangeService.ts";
import { StudentLoginService } from "./service/studentLoginService.ts";
import { buildApp } from "./http/appFactory.ts";
import { ExternalIdentityDirectory } from "./service/externalIdentityDirectory.ts";
import { DingtalkAppTokenClient } from "./broker/connectors/dingtalk/tokenClient.ts";
import { DingtalkHttpJsonFetch } from "./broker/connectors/dingtalk/httpJsonFetch.ts";
import { DingtalkIdentityResolver } from "./broker/connectors/dingtalk/identityResolver.ts";
import { DingtalkScanService } from "./broker/connectors/dingtalk/scanService.ts";
import { DingtalkFreeLoginService } from "./broker/connectors/dingtalk/freeLoginService.ts";
import { DingtalkStreamEventService } from "./broker/connectors/dingtalk/streamEventService.ts";
import { MemoryAuthStateStore } from "./broker/connectors/dingtalk/memoryAuthStateStore.ts";
import { PgAuthStateStore } from "./broker/connectors/pgAuthStateStore.ts";
import { createDingtalkRouteRegistrar } from "./broker/connectors/dingtalk/routes.ts";
import { KeycloakTokenVerifier } from "./keycloak/tokenVerifier.ts";
import { KeycloakAdminClient } from "./keycloak/adminClient.ts";

const config = loadConfig();
if (!config.databaseUrl) throw new Error("DATABASE_URL is required");

if (config.internalApiToken.length < 32) {
  throw new Error("INTERNAL_API_TOKEN must be at least 32 characters");
}

const pg = new PgDatabase(config.databaseUrl);
const db = new GuardedDatabase(pg, config.databaseRole);
const authStateStore =
  config.authStateStore === "pg"
    ? new PgAuthStateStore({
        db: pg,
        sourceSystem: "dingtalk",
        appRole: config.databaseRole,
      })
    : new MemoryAuthStateStore();
const verifier = KeycloakTokenVerifier.withRemoteJwks({
  issuer: config.keycloakIssuer,
  audience: config.keycloakAudience,
  jwksUrl: config.keycloakJwksUrl,
  maxAccessTokenTtlSeconds: config.accessTokenTtlSeconds,
});
const directory = new IdentityDirectory({
  db,
  config,
  limiter: new RateLimiter(),
});
const keycloak = new KeycloakAdminClient({
  adminBaseUrl: config.keycloakAdminBaseUrl,
  tokenUrl: `${config.keycloakIssuer.replace(/\/+$/, "")}/protocol/openid-connect/token`,
  clientId: config.keycloakAdminClientId,
  clientSecret: config.keycloakAdminClientSecret,
});
const logout = new LogoutService({
  db,
  verifier,
  keycloak,
  tenantId: config.tenantId,
  accessTokenTtlSeconds: config.accessTokenTtlSeconds,
});
const loginTickets = new LoginTicketService({
  db,
  rawDb: pg,
  config,
  databaseRole: config.databaseRole,
});
const claimBatches = new ClaimBatchService({ db, config });
const studentLogins = new StudentLoginService({ db, config });
const phoneChanges = new PhoneChangeService({ db, config, studentLogins });
const app = buildApp({
  config,
  directory,
  logout,
  loginTickets,
  claimBatches,
  phoneChanges,
  studentLogins,
  verifier,
  db,
  ...(config.dingtalkEnabled
    ? (() => {
        const dingtalkFetch = new DingtalkHttpJsonFetch();
        const appToken = new DingtalkAppTokenClient({
          clientId: config.dingtalkClientId,
          clientSecret: config.dingtalkClientSecret,
          apiBaseUrl: config.dingtalkApiBaseUrl,
          fetch: dingtalkFetch,
        });
        const externalDirectory = new ExternalIdentityDirectory({ db, config });
        const resolver = new DingtalkIdentityResolver({
          directory: externalDirectory,
          config: {
            clientId: config.dingtalkClientId,
            corpId: config.dingtalkCorpId,
            appToken,
            fetch: dingtalkFetch,
          },
        });
        const dingtalkScan = new DingtalkScanService({
          config: {
            clientId: config.dingtalkClientId,
            clientSecret: config.dingtalkClientSecret,
            corpId: config.dingtalkCorpId,
            redirectUrl: config.dingtalkRedirectUrl,
            stateTtlSeconds: 300,
          },
          fetch: dingtalkFetch,
          stateStore: authStateStore,
          resolver,
        });
        const dingtalkFreeLogin = new DingtalkFreeLoginService({
          config: {
            corpId: config.dingtalkCorpId,
            appToken,
            fetch: dingtalkFetch,
          },
          resolver,
        });
        const dingtalkStreamEvents = new DingtalkStreamEventService({ db, config });
        return {
          connectors: [
            createDingtalkRouteRegistrar({
              scan: dingtalkScan,
              freeLogin: dingtalkFreeLogin,
              stream: dingtalkStreamEvents,
                  keycloakLoginUrl: config.keycloakLoginUrl,
                  loginTickets,
                  eventInternalToken: config.internalApiToken,
            }),
          ],
        };
      })()
    : {}),
});

const port = Number.parseInt(process.env.PORT ?? "8080", 10);
await app.listen({ port, host: "0.0.0.0" });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await app.close();
    await pg.close();
    process.exit(0);
  });
}
