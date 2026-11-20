import type { GuardedDatabase } from "../store/db.ts";
import { newId, withTenant } from "../store/db.ts";
import type { KeycloakSessionAdmin } from "../keycloak/adminClient.ts";
import type { KeycloakTokenVerifier } from "../keycloak/tokenVerifier.ts";
import { writeAudit } from "./auditStore.ts";
import type { PersonaType } from "../domain/persona.ts";
import type { RequestMeta } from "./identityDirectory.ts";

export interface LogoutResult {
  jobId: string;
  residualSeconds: number;
  tier: string;
  revokedTokens: 0;
}

/**
 * L1 + L5 登出。
 *
 * L1 由 Keycloak 的 end_session_endpoint 完成（浏览器侧）；
 * 这里的 API 登出通过 Keycloak Admin API 终止会话，动作 A/B 分开。
 * L5 不再由 broker 撤销 jti：已签发 JWT 的残留上限就是 Keycloak
 * access token TTL，broker 不能也不应该假装能让无状态 JWT 立刻消失。
 */
export class LogoutService {
  private readonly db: GuardedDatabase;
  private readonly verifier: KeycloakTokenVerifier;
  private readonly keycloak: KeycloakSessionAdmin;
  private readonly tenantId: string;
  private readonly accessTokenTtlSeconds: number;
  private readonly now: () => number;

  constructor(deps: {
    db: GuardedDatabase;
    verifier: KeycloakTokenVerifier;
    keycloak: KeycloakSessionAdmin;
    tenantId: string;
    accessTokenTtlSeconds: number;
    now?: () => number;
  }) {
    this.db = deps.db;
    this.verifier = deps.verifier;
    this.keycloak = deps.keycloak;
    this.tenantId = deps.tenantId;
    this.accessTokenTtlSeconds = deps.accessTokenTtlSeconds;
    this.now = deps.now ?? Date.now;
  }

  /** 用户退出当前设备：动作 B，终止 token 对应的 Keycloak 会话。 */
  async logout(input: { token: string; meta: RequestMeta }): Promise<LogoutResult> {
    const claims = await this.verifier.verify(input.token);
    await this.keycloak.terminateSession(claims.sub, claims.sid);
    return this.record({
      personId: claims.sub,
      sessionId: claims.sid,
      jtiExpiresAt: claims.exp * 1000,
      personaType: claims.active_persona,
      triggeredBy: "user",
      action: "B",
      meta: input.meta,
    });
  }

  /**
   * 管理员踢人：动作 A（全部会话）或 B（指定 sid）。
   * 动作 A 不尝试枚举本地 session 镜像——Keycloak 才是会话权威。
   */
  async adminTerminate(input: {
    personId: string;
    sid?: string | null;
    action: "A" | "B" | "C";
    actorPersonId: string;
    meta: RequestMeta;
  }): Promise<LogoutResult> {
    if (input.action === "A") {
      await this.keycloak.terminateAllSessions(input.personId);
    } else if (input.action === "C") {
      await this.keycloak.terminateAllRealmSessions();
    } else {
      if (!input.sid) {
        throw new Error("action B requires a Keycloak sid");
      }
      await this.keycloak.terminateSession(input.personId, input.sid);
    }
    return this.record({
      personId: input.personId,
      sessionId: input.sid ?? null,
      jtiExpiresAt: null,
      personaType: null,
      triggeredBy: "admin",
      action: input.action,
      meta: input.meta,
      actorPersonId: input.actorPersonId,
    });
  }

  /** 给浏览器前端构造 L1 跳转；id_token 由 OIDC 客户端自己持有，broker 不保存。 */
  buildEndSessionUrl(input: {
    issuer: string;
    idTokenHint?: string | null;
    postLogoutRedirectUri?: string | null;
  }): string {
    const url = new URL(`${input.issuer.replace(/\/+$/, "")}/protocol/openid-connect/logout`);
    if (input.idTokenHint) url.searchParams.set("id_token_hint", input.idTokenHint);
    if (input.postLogoutRedirectUri) {
      url.searchParams.set("post_logout_redirect_uri", input.postLogoutRedirectUri);
    }
    return url.toString();
  }

  private async record(input: {
    personId: string;
    sessionId: string | null;
    jtiExpiresAt: number | null;
    personaType: PersonaType | null;
    triggeredBy: "user" | "admin";
    action: "A" | "B" | "C";
    meta: RequestMeta;
    actorPersonId?: string;
  }): Promise<LogoutResult> {
    return withTenant(this.tenantId, () =>
      this.db.transaction(async (tx) => {
        const jobId = newId();
        const residual = input.jtiExpiresAt
          ? Math.min(
              this.accessTokenTtlSeconds,
              Math.max(0, Math.ceil((input.jtiExpiresAt - this.now()) / 1000)),
            )
          : this.accessTokenTtlSeconds;
        await tx.query(
          `insert into logout_job
             (job_id, tenant_id, session_id, person_id, triggered_by, action, completed_at, result)
           values ($1, $2, $3, $4, $5, $6, now(), 'done')`,
          [
            jobId,
            this.tenantId,
            input.sessionId,
            input.personId,
            input.triggeredBy,
            input.action,
          ],
        );
        await writeAudit(tx, this.tenantId, {
          actorPersonId: input.actorPersonId ?? input.personId,
          action: "auth.logout",
          resourceType: "keycloak_session",
          resourceId: input.sessionId,
          personaType: input.personaType,
          result: "allow",
          sourceIp: input.meta.sourceIp,
          userAgent: input.meta.userAgent,
          detail: { action: input.action, revokedTokens: 0, residualSeconds: residual },
        });
        return {
          jobId,
          residualSeconds: residual,
          tier: "L1+L5",
          revokedTokens: 0,
        } satisfies LogoutResult;
      }),
    );
  }
}
