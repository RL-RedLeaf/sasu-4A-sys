import { timingSafeEqual } from "node:crypto";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { AppConfig } from "../config.ts";
import type { IdentityDirectory } from "../service/identityDirectory.ts";
import type { LogoutService } from "../service/logoutService.ts";
import type { KeycloakClaims, KeycloakTokenVerifier } from "../keycloak/tokenVerifier.ts";
import type { GuardedDatabase } from "../store/db.ts";
import { withTenant } from "../store/db.ts";
import { AppError, forbidden, unauthenticated } from "../domain/errors.ts";
import type { DingtalkScanService } from "../broker/connectors/dingtalk/scanService.ts";
import type { DingtalkFreeLoginService } from "../broker/connectors/dingtalk/freeLoginService.ts";
import type { DingtalkStreamEventService } from "../broker/connectors/dingtalk/streamEventService.ts";

export interface AppDeps {
  config: AppConfig;
  directory: IdentityDirectory;
  logout: LogoutService;
  verifier: KeycloakTokenVerifier;
  db: GuardedDatabase;
  dingtalkScan?: DingtalkScanService;
  dingtalkFreeLogin?: DingtalkFreeLoginService;
  dingtalkStreamEvents?: DingtalkStreamEventService;
}

const bearer = (request: FastifyRequest): string => {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    throw new AppError("UNAUTHENTICATED", 401, "请先登录");
  }
  return header.slice("Bearer ".length).trim();
};

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 公开 API 只接受 Keycloak 签发的 RS256 access token。
 * broker 不再提供 /auth/login 或 /auth/claim 这类“自己发 token”的入口。
 *
 * `/internal/keycloak/*` 是给 Keycloak SPI 的目录/策略接口，使用服务间
 * 凭证而不是浏览器 cookie。生产环境还必须叠加 mTLS 或网络策略。
 */
export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: { redact: ["req.headers.authorization", "req.headers.cookie"] },
    disableRequestLogging: true,
  });

  const meta = (request: FastifyRequest) => ({
    sourceIp: request.ip ?? null,
    userAgent: request.headers["user-agent"] ?? null,
  });

  const requireInternal = (request: FastifyRequest): void => {
    const token = request.headers["x-sasu-internal-token"];
    if (
      typeof token !== "string" ||
      !safeEqual(token, deps.config.internalApiToken)
    ) {
      throw unauthenticated("INTERNAL_UNAUTHENTICATED");
    }
  };

  const withAuth = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<KeycloakClaims> => {
    const claims = await deps.verifier.verify(bearer(request));
    reply.header("cache-control", "no-store");
    return claims;
  };

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      reply.status(error.httpStatus).send({ code: error.code, message: error.publicMessage });
      return;
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      reply.status(status).send({ code: "BAD_REQUEST", message: "请求参数不合法" });
      return;
    }
    reply.status(500).send({ code: "INTERNAL_ERROR", message: "服务暂时不可用" });
  });

  app.get("/health", async () => ({ status: "ok", idp: "keycloak" }));

  app.get("/auth/dingtalk/scan", async (_request, reply) => {
    if (!deps.dingtalkScan) throw new AppError("DINGTALK_DISABLED", 404, "钉钉登录未启用");
    const result = await deps.dingtalkScan.buildAuthorizationUrl();
    reply.header("cache-control", "no-store");
    return result;
  });

  app.get<{ Querystring: { authCode?: string; state?: string; code?: string } }>(
    "/callback/dingtalk/scan",
    async (request, reply) => {
      if (!deps.dingtalkScan) throw new AppError("DINGTALK_DISABLED", 404, "钉钉登录未启用");
      const authCode = request.query.authCode ?? request.query.code;
      const state = request.query.state;
      if (!authCode || !state) {
        throw new AppError("BAD_REQUEST", 400, "缺少钉钉回调参数");
      }
      const person = await deps.dingtalkScan.complete({
        authCode,
        state,
        meta: meta(request),
      });
      reply.status(200);
      return {
        personId: person.personId,
        next: "keycloak-authentication",
        message: "钉钉身份已验证，请通过 Keycloak 完成登录与身份选择",
      };
    },
  );

  app.post<{ Body: { authCode?: string } }>(
    "/auth/dingtalk/freeLogin",
    async (request) => {
      if (!deps.dingtalkFreeLogin) {
        throw new AppError("DINGTALK_DISABLED", 404, "钉钉登录未启用");
      }
      const authCode = request.body?.authCode;
      if (!authCode) throw new AppError("BAD_REQUEST", 400, "authCode is required");
      const person = await deps.dingtalkFreeLogin.complete({
        authCode,
        meta: meta(request),
      });
      return {
        personId: person.personId,
        next: "keycloak-authentication",
        message: "钉钉身份已验证，请通过 Keycloak 完成登录与身份选择",
      };
    },
  );

  app.post<{
    Body: {
      eventId?: string;
      corpId?: string;
      eventType?: string;
      userId?: string;
      version?: number;
    };
  }>("/callback/dingtalk/stream", async (request) => {
    if (!deps.dingtalkStreamEvents) {
      throw new AppError("DINGTALK_DISABLED", 404, "钉钉事件订阅未启用");
    }
    const body = request.body ?? {};
    if (!body.eventId || !body.corpId || !body.eventType) {
      throw new AppError("BAD_REQUEST", 400, "eventId, corpId and eventType are required");
    }
    const result = await deps.dingtalkStreamEvents.process({
      eventId: body.eventId,
      corpId: body.corpId,
      eventType: body.eventType,
      userId: body.userId ?? null,
      version: body.version ?? null,
    });
    return result;
  });

  /**
   * Keycloak UserStorageProvider 的查号入口。
   * 输入是登录名（手机号），broker 归一后只查 phone_hash；明文不落库。
   */
  app.post<{ Body: { login?: string; phone?: string } }>(
    "/internal/keycloak/users/lookup",
    async (request) => {
      requireInternal(request);
      const login = request.body?.login ?? request.body?.phone;
      if (!login) throw new AppError("BAD_REQUEST", 400, "login is required");
      const person = await deps.directory.lookupByLogin({ login });
      if (!person) return { user: null };
      return {
        user: {
          personId: person.personId,
          username: person.personId,
          enabled: true,
          tenantId: person.tenantId,
          authEpoch: person.authEpoch,
          personas: person.personas,
        },
      };
    },
  );

  app.get<{ Params: { personId: string } }>(
    "/internal/keycloak/users/:personId",
    async (request) => {
      requireInternal(request);
      const person = await deps.directory.getPerson(request.params.personId);
      if (!person) return { user: null };
      return {
        user: {
          personId: person.personId,
          username: person.personId,
          enabled: true,
          tenantId: person.tenantId,
          authEpoch: person.authEpoch,
          personas: person.personas,
        },
      };
    },
  );

  app.post<{ Body: { personId?: string; password?: string } }>(
    "/internal/keycloak/credentials/verify",
    async (request) => {
      requireInternal(request);
      const personId = request.body?.personId;
      const password = request.body?.password;
      if (!personId || !password) {
        throw new AppError("BAD_REQUEST", 400, "personId and password are required");
      }
      return deps.directory.verifyPassword({ personId, password, meta: meta(request) });
    },
  );

  app.post<{ Body: { phone?: string; claimCode?: string; password?: string } }>(
    "/internal/keycloak/claim",
    async (request) => {
      requireInternal(request);
      const body = request.body ?? {};
      if (!body.phone || !body.claimCode || !body.password) {
        throw new AppError("BAD_REQUEST", 400, "phone, claimCode and password are required");
      }
      return deps.directory.claim({
        phone: body.phone,
        claimCode: body.claimCode,
        password: body.password,
        meta: meta(request),
      });
    },
  );

  app.get<{ Params: { personId: string } }>(
    "/internal/keycloak/users/:personId/personas",
    async (request) => {
      requireInternal(request);
      const person = await deps.directory.getPerson(request.params.personId);
      if (!person) throw new AppError("PERSON_NOT_FOUND", 404, "账号不存在");
      return { personas: person.personas };
    },
  );

  app.post<{
    Body: { personId?: string; personaId?: string; studentId?: string | null };
  }>("/internal/keycloak/personas/resolve", async (request) => {
    requireInternal(request);
    const body = request.body ?? {};
    if (!body.personId || !body.personaId) {
      throw new AppError("BAD_REQUEST", 400, "personId and personaId are required");
    }
    return deps.directory.resolvePersona({
      personId: body.personId,
      personaId: body.personaId,
      studentId: body.studentId ?? null,
    });
  });

  app.get<{
    Params: { personaId: string };
    Querystring: { personId?: string; currentStudentId?: string };
  }>("/internal/keycloak/personas/:personaId/children", async (request) => {
    requireInternal(request);
    const personId = request.query.personId;
    if (!personId) throw new AppError("BAD_REQUEST", 400, "personId is required");
    return deps.directory.children({
      personId,
      personaId: request.params.personaId,
      currentStudentId: request.query.currentStudentId ?? null,
    });
  });

  app.post("/auth/logout", async (request) => {
    return deps.logout.logout({ token: bearer(request), meta: meta(request) });
  });

  app.get("/me", async (request, reply) => {
    const claims = await withAuth(request, reply);
    return {
      personId: claims.sub,
      tenantId: claims.tenant_id,
      personaId: claims.persona_id,
      activePersona: claims.active_persona,
      currentStudentId: claims.current_student_id,
      sessionId: claims.sid,
      authEpoch: claims.auth_epoch,
    };
  });

  app.get("/me/children", async (request, reply) => {
    const claims = await withAuth(request, reply);
    if (claims.active_persona !== "guardian") throw forbidden("NOT_GUARDIAN_PERSONA");
    return deps.directory.children({
      personId: claims.sub,
      personaId: claims.persona_id,
      currentStudentId: claims.current_student_id,
    });
  });

  /**
   * 示例受保护资源：按子应用同样的口径校验“当前孩子”。
   * 真实应用应复制这段判定，而不是信任前端传入的 student_id。
   */
  app.get<{ Params: { studentId: string } }>(
    "/demo/students/:studentId/scores",
    async (request, reply) => {
      const claims = await withAuth(request, reply);
      const studentId = request.params.studentId;
      return withTenant(claims.tenant_id, () =>
        deps.db.transaction(async (tx) => {
          await deps.directory.authorizeStudentAccess(tx, claims, studentId);
          const rows = await tx.query<{ display_name: string }>(
            "select display_name from student where student_id = $1 and tenant_id = $2",
            [studentId, claims.tenant_id],
          );
          return {
            studentId,
            displayName: rows[0]?.display_name ?? null,
            scores: [],
          };
        }),
      );
    },
  );

  return app;
}
