import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "../../../domain/errors.ts";
import type { ConnectorRouteRegistrar } from "../connector.ts";
import type { DingtalkScanService } from "./scanService.ts";
import type { DingtalkFreeLoginService } from "./freeLoginService.ts";
import type { DingtalkStreamEventService } from "./streamEventService.ts";
import type { LoginTicketService } from "../../../service/loginTicketService.ts";

export interface DingtalkRouteHandlers {
  scan?: DingtalkScanService;
  freeLogin?: DingtalkFreeLoginService;
  stream?: DingtalkStreamEventService;
  keycloakLoginUrl?: string;
  loginTickets?: Pick<LoginTicketService, "issue">;
  /**
   * 事件回调的服务间凭证。
   *
   * Stream 事件由本服务自己的订阅进程（未来引入的 WebSocket 客户端）转发，
   * 浏览器和外部网络不应直接调用该端点。缺省时不放行，而不是默认开放。
   */
  eventInternalToken?: string;
}

/**
 * 事件回调的调用方认证。
 *
 * 只校验 corpId 是不够的：corpId 在校内属于半公开信息，任何人都能伪造一条
 * `user_leave_org` 把账号置为 disabled。若将来改用钉钉 HTTP 推送（而非本服务
 * 主动订阅），钉钉无法携带自定义请求头，那时必须换成钉钉签名校验，
 * 不能沿用这里的共享凭证。
 */
function requireEventCredential(request: FastifyRequest, expected: string | undefined): void {
  if (!expected) {
    throw new AppError(
      "DINGTALK_EVENT_UNAUTHENTICATED",
      503,
      "钉钉事件回调未配置服务凭证",
    );
  }
  const provided = request.headers["x-sasu-internal-token"];
  if (typeof provided !== "string" || !safeEqual(provided, expected)) {
    throw new AppError("DINGTALK_EVENT_UNAUTHENTICATED", 401, "无权调用该接口");
  }
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const disabled = (): AppError =>
  new AppError("DINGTALK_DISABLED", 404, "钉钉登录未启用");

const meta = (request: FastifyRequest): { sourceIp: string | null; userAgent: string | null } => ({
  sourceIp: request.ip ?? null,
  userAgent: request.headers["user-agent"] ?? null,
});

function keycloakNext(
  loginTicket: string,
  loginUrlTemplate: string | undefined,
): { redirectTo?: string } {
  if (!loginUrlTemplate) return {};
  return {
    redirectTo: loginUrlTemplate.replace("{sasu_ticket}", encodeURIComponent(loginTicket)),
  };
}

/**
 * 钉钉身份源 connector 的全部对外路由。
 * 钉钉专有的字段（authCode/state、corpId/eventType）只允许出现在本文件。
 */
export function createDingtalkRouteRegistrar(handlers: DingtalkRouteHandlers): ConnectorRouteRegistrar {
  return {
    register(app: FastifyInstance) {
      if (handlers.scan) {
        app.get("/auth/dingtalk/scan", async (_request: FastifyRequest, reply: FastifyReply) => {
          const result = await handlers.scan!.buildAuthorizationUrl();
          reply.header("cache-control", "no-store");
          return result;
        });

        app.get<{ Querystring: { authCode?: string; state?: string; code?: string } }>(
          "/callback/dingtalk/scan",
          async (request, reply) => {
            const authCode = request.query.authCode ?? request.query.code;
            const state = request.query.state;
            if (!authCode || !state) {
              throw new AppError("BAD_REQUEST", 400, "缺少钉钉回调参数");
            }
            const person = await handlers.scan!.complete({
              authCode,
              state,
              meta: meta(request),
            });
            if (!handlers.loginTickets) {
              throw new AppError("INTERNAL_ERROR", 500, "服务暂时不可用");
            }
            const ticket = await handlers.loginTickets.issue({
              sourceSystem: "dingtalk",
              personId: person.personId,
              meta: meta(request),
            });
            reply.status(200);
            reply.header("cache-control", "no-store");
            return {
              personId: person.personId,
              loginTicket: ticket.ticket,
              next: "keycloak-authentication",
              ...keycloakNext(ticket.ticket, handlers.keycloakLoginUrl),
            };
          },
        );
      }

      if (handlers.freeLogin) {
        app.post<{ Body: { authCode?: string } }>(
          "/auth/dingtalk/freeLogin",
          async (request, reply) => {
            const authCode = request.body?.authCode;
            if (!authCode) throw new AppError("BAD_REQUEST", 400, "authCode is required");
            const person = await handlers.freeLogin!.complete({
              authCode,
              meta: meta(request),
            });
            if (!handlers.loginTickets) {
              throw new AppError("INTERNAL_ERROR", 500, "服务暂时不可用");
            }
            const ticket = await handlers.loginTickets.issue({
              sourceSystem: "dingtalk",
              personId: person.personId,
              meta: meta(request),
            });
            reply.header("cache-control", "no-store");
            return {
              personId: person.personId,
              loginTicket: ticket.ticket,
              next: "keycloak-authentication",
              ...keycloakNext(ticket.ticket, handlers.keycloakLoginUrl),
            };
          },
        );
      }

      if (handlers.stream) {
        app.post<{
          Body: {
            eventId?: string;
            corpId?: string;
            eventType?: string;
            userId?: string;
            version?: number;
          };
        }>("/callback/dingtalk/stream", async (request) => {
          requireEventCredential(request, handlers.eventInternalToken);
          const body = request.body ?? {};
          if (!body.eventId || !body.corpId || !body.eventType) {
            throw new AppError("BAD_REQUEST", 400, "eventId, corpId and eventType are required");
          }
          return handlers.stream!.process({
            eventId: body.eventId,
            corpId: body.corpId,
            eventType: body.eventType,
            userId: body.userId ?? null,
            version: body.version ?? null,
          });
        });
      }
    },
  };
}
