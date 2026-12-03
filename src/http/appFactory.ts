import { timingSafeEqual } from "node:crypto";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { AppConfig } from "../config.ts";
import type { IdentityDirectory } from "../service/identityDirectory.ts";
import type { LogoutService } from "../service/logoutService.ts";
import type { LoginTicketService } from "../service/loginTicketService.ts";
import type { ClaimBatchService } from "../service/claimBatchService.ts";
import type { PhoneChangeService } from "../service/phoneChangeService.ts";
import type { StudentLoginService } from "../service/studentLoginService.ts";
import type { KeycloakClaims, KeycloakTokenVerifier } from "../keycloak/tokenVerifier.ts";
import type { GuardedDatabase } from "../store/db.ts";
import { withTenant } from "../store/db.ts";
import { AppError, forbidden, unauthenticated } from "../domain/errors.ts";
import type { ConnectorRouteRegistrar } from "../broker/connectors/connector.ts";

export interface AppDeps {
  config: AppConfig;
  directory: IdentityDirectory;
  logout: LogoutService;
  loginTickets: LoginTicketService;
  claimBatches: ClaimBatchService;
  phoneChanges: PhoneChangeService;
  studentLogins: StudentLoginService;
  verifier: KeycloakTokenVerifier;
  db: GuardedDatabase;
  /**
   * 身份源 connector 的路由挂载。核心层不认识任何具体来源；
   * 钉钉/微信的专有字段只存在于各自 connector 的 routes 中。
   */
  connectors?: ConnectorRouteRegistrar[];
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
    logger: {
      redact: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers.x-sasu-internal-token",
      ],
    },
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

  // connector 只通过统一注册器挂载路由；核心层不知道任何具体来源。
  for (const connector of deps.connectors ?? []) {
    connector.register(app);
  }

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

  app.post<{ Body: { ticket?: string } }>(
    "/internal/keycloak/login-tickets/redeem",
    async (request, reply) => {
      requireInternal(request);
      const ticket = request.body?.ticket;
      if (!ticket) throw new AppError("BAD_REQUEST", 400, "ticket is required");
      const result = await deps.loginTickets.redeem({ ticket, meta: meta(request) });
      reply.header("cache-control", "no-store");
      return {
        personId: result.personId,
        tenantId: result.tenantId,
        authEpoch: result.authEpoch,
      };
    },
  );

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

  /**
   * 认领码批次：生成即导出，明文只在这一个响应里出现一次。
   *
   * 管理端 RBAC 尚未建立（Phase 2 的角色系统），因此这里与其余 `/internal/keycloak/*`
   * 同构：要求服务凭证，`actorPersonId` 由调用方声明并写入审计。不要把这个接口
   * 直接暴露给浏览器——它能批量发放可接管账号的凭证。
   */
  app.post<{
    Body: {
      classScope?: string;
      expiresInDays?: number;
      actorPersonId?: string;
      format?: "csv" | "json";
      /** guardian=家长（默认），student=学生本人。 */
      audience?: "guardian" | "student";
    };
  }>("/internal/keycloak/claim-batches", async (request, reply) => {
    requireInternal(request);
    const body = request.body ?? {};
    if (!body.classScope || !body.actorPersonId) {
      throw new AppError("BAD_REQUEST", 400, "classScope and actorPersonId are required");
    }
    const result = await deps.claimBatches.generate({
      classScope: body.classScope,
      expiresInDays: body.expiresInDays,
      actorPersonId: body.actorPersonId,
      audience: body.audience,
      meta: meta(request),
    });
    reply.header("cache-control", "no-store");
    reply.header("x-sasu-batch-id", result.batchId);

    if (body.format === "json") return result;

    reply.header("content-type", "text/csv; charset=utf-8");
    reply.header(
      "content-disposition",
      `attachment; filename="claim-batch-${result.batchId}.csv"`,
    );
    return reply.send(deps.claimBatches.toCsv(result));
  });

  app.post<{ Params: { batchId: string }; Body: { actorPersonId?: string } }>(
    "/internal/keycloak/claim-batches/:batchId/revoke",
    async (request) => {
      requireInternal(request);
      const actorPersonId = request.body?.actorPersonId;
      if (!actorPersonId) throw new AppError("BAD_REQUEST", 400, "actorPersonId is required");
      return deps.claimBatches.revoke({
        batchId: request.params.batchId,
        actorPersonId,
        meta: meta(request),
      });
    },
  );

  app.get<{ Params: { batchId: string } }>(
    "/internal/keycloak/claim-batches/:batchId",
    async (request) => {
      requireInternal(request);
      return deps.claimBatches.describe(request.params.batchId);
    },
  );

  app.post<{ Params: { changeId: string }; Body: { actorPersonId?: string; reason?: string } }>(
    "/internal/keycloak/phone-changes/:changeId/approve",
    async (request) => {
      requireInternal(request);
      const actorPersonId = request.body?.actorPersonId;
      if (!actorPersonId) throw new AppError("BAD_REQUEST", 400, "actorPersonId is required");
      return deps.phoneChanges.approve({
        changeId: request.params.changeId,
        actorPersonId,
        reason: request.body?.reason ?? null,
        meta: meta(request),
      });
    },
  );

  app.post<{ Params: { changeId: string }; Body: { actorPersonId?: string; reason?: string } }>(
    "/internal/keycloak/phone-changes/:changeId/reject",
    async (request) => {
      requireInternal(request);
      const actorPersonId = request.body?.actorPersonId;
      if (!actorPersonId) throw new AppError("BAD_REQUEST", 400, "actorPersonId is required");
      return deps.phoneChanges.reject({
        changeId: request.params.changeId,
        actorPersonId,
        reason: request.body?.reason ?? null,
        meta: meta(request),
      });
    },
  );

  /**
   * 给学生分配派生登录名（`家长号.序号`），用于没有本人手机号的学生。
   *
   * 与其余 `/internal/keycloak/*` 同构：需要服务凭证。`guardianPhone` 必须传
   * 明文——派生名要在这一刻算出来，库里没有任何地方保存明文号。
   */
  app.post<{
    Body: { studentId?: string; guardianPhone?: string; actorPersonId?: string };
  }>("/internal/keycloak/student-logins/derive", async (request, reply) => {
    requireInternal(request);
    const body = request.body ?? {};
    if (!body.studentId || !body.guardianPhone || !body.actorPersonId) {
      throw new AppError(
        "BAD_REQUEST",
        400,
        "studentId, guardianPhone and actorPersonId are required",
      );
    }
    const result = await deps.studentLogins.derive({
      studentId: body.studentId,
      guardianPhone: body.guardianPhone,
      actorPersonId: body.actorPersonId,
      meta: meta(request),
    });
    // 明文登录名只在这一次响应里出现，禁止任何中间层缓存
    reply.header("cache-control", "no-store");
    return result;
  });

  /**
   * 学生入口的登录名解析：输入家长手机号（可选学生姓名），返回可直接带进
   * Keycloak 的登录名。
   *
   * **这是 broker 唯一的无鉴权公开端点**：它必须能在用户登录之前调用。
   * 因此不返回 person_id / student_id / 班级，失败统一 404，并按
   * 「手机号 + IP」双维度限流（口径与登录失败一致）。
   */
  app.post<{ Body: { phone?: string; studentName?: string | null } }>(
    "/auth/resolve-student-login",
    async (request, reply) => {
      const body = request.body ?? {};
      if (!body.phone) throw new AppError("BAD_REQUEST", 400, "phone is required");
      reply.header("cache-control", "no-store");
      return deps.studentLogins.resolve({
        phone: body.phone,
        studentName: body.studentName ?? null,
        meta: meta(request),
      });
    },
  );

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
   * 换绑手机号：用户自助发起，管理员在后台核验后生效（本期无短信）。
   * personId 只来自 token，不接受请求体传入。
   */
  app.post<{ Body: { newPhone?: string } }>("/me/phone-change", async (request, reply) => {
    const claims = await withAuth(request, reply);
    const newPhone = request.body?.newPhone;
    if (!newPhone) throw new AppError("BAD_REQUEST", 400, "newPhone is required");
    return deps.phoneChanges.request({
      personId: claims.sub,
      newPhone,
      meta: meta(request),
    });
  });

  app.get("/me/phone-change", async (request, reply) => {
    const claims = await withAuth(request, reply);
    return { pending: await deps.phoneChanges.pendingFor(claims.sub) };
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
