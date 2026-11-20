import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "../../../domain/errors.ts";
import type { ConnectorRouteRegistrar } from "../connector.ts";
import type { DingtalkScanService } from "./scanService.ts";
import type { DingtalkFreeLoginService } from "./freeLoginService.ts";
import type { DingtalkStreamEventService } from "./streamEventService.ts";

export interface DingtalkRouteHandlers {
  scan?: DingtalkScanService;
  freeLogin?: DingtalkFreeLoginService;
  stream?: DingtalkStreamEventService;
}

const disabled = (): AppError =>
  new AppError("DINGTALK_DISABLED", 404, "钉钉登录未启用");

const meta = (request: FastifyRequest): { sourceIp: string | null; userAgent: string | null } => ({
  sourceIp: request.ip ?? null,
  userAgent: request.headers["user-agent"] ?? null,
});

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
            reply.status(200);
            return {
              personId: person.personId,
              next: "keycloak-authentication",
              message: "钉钉身份已验证，请通过 Keycloak 完成登录与身份选择",
            };
          },
        );
      }

      if (handlers.freeLogin) {
        app.post<{ Body: { authCode?: string } }>(
          "/auth/dingtalk/freeLogin",
          async (request) => {
            const authCode = request.body?.authCode;
            if (!authCode) throw new AppError("BAD_REQUEST", 400, "authCode is required");
            const person = await handlers.freeLogin!.complete({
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
