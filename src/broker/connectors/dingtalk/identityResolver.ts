import { createHash } from "node:crypto";
import type { IdentityResolver } from "../types.ts";
import type { ExternalIdentityDirectory } from "../../../service/externalIdentityDirectory.ts";

export interface DingtalkIdentityResolverConfig {
  clientId: string;
  corpId: string;
  appToken: { getAccessToken(): Promise<string> };
  fetch: {
    json<T>(
      url: string,
      init?: RequestInit & { token?: string; json?: unknown },
    ): Promise<T>;
  };
}

interface DingtalkUserIdResponse {
  result?: { userid?: string };
  userid?: string;
}

/**
 * DingTalk-specific ID conversion happens only here. The core directory receives
 * the generic four-tuple and never sees corpId / unionId as architecture fields.
 */
export class DingtalkIdentityResolver implements IdentityResolver {
  private readonly deps: {
      directory: ExternalIdentityDirectory;
      config: DingtalkIdentityResolverConfig;
  };

  constructor(deps: {
    directory: ExternalIdentityDirectory;
    config: DingtalkIdentityResolverConfig;
  }) {
    this.deps = deps;
  }

  async resolve(input: {
    sourceSystem: "dingtalk";
    idType: "user_id" | "union_id";
    externalScope: string;
    externalId: string;
    meta: { sourceIp: string | null; userAgent: string | null };
  }): Promise<{ personId: string } | null> {
    let identity = {
      sourceSystem: input.sourceSystem,
      idType: input.idType,
      externalScope: input.externalScope,
      externalId: input.externalId,
    };
    if (input.idType === "union_id" && input.externalScope === this.appScope()) {
      try {
        const appToken = await this.deps.config.appToken.getAccessToken();
        const response = await this.deps.config.fetch.json<DingtalkUserIdResponse>(
          `https://oapi.dingtalk.com/topapi/user/getbyunionid?unionId=${encodeURIComponent(input.externalId)}`,
          { method: "GET", token: appToken },
        );
        const userId = response.result?.userid ?? response.userid;
        if (userId) {
          identity = {
            sourceSystem: "dingtalk",
            idType: "user_id",
            externalScope: this.deps.config.corpId,
            externalId: userId,
          };
        }
      } catch {
        // 可见范围受限或钉钉 API 异常时退回 union_id 绑定；仍无法解析则拒绝。
      }
    }

    return this.deps.directory.resolve(identity, input.meta);
  }

  private appScope(): string {
    return createHash("sha256").update(this.deps.config.clientId).digest("hex");
  }
}
