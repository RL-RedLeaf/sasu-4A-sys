import type { FastifyInstance } from "fastify";

/**
 * 身份源 connector 的统一挂载接口。
 *
 * 核心层（http/appFactory）只知道这个接口，不 import 任何具体来源的类型；
 * 来源差异（corpId/unionId/openid、渠道、事件格式）只允许出现在各 connector 目录内。
 */
export interface ConnectorRouteRegistrar {
  register(app: FastifyInstance): void;
}
