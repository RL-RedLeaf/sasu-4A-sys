import type { GuardedDatabase } from "../../../store/db.ts";
import { withTenant } from "../../../store/db.ts";
import type { AppConfig } from "../../../config.ts";
import { writeAudit } from "../../../service/auditStore.ts";
import { AppError } from "../../../domain/errors.ts";

export interface DingtalkStreamEvent {
  eventId: string;
  corpId: string;
  eventType: string;
  userId?: string | null;
  version?: number | null;
}

interface ExistingEventRow {
  event_id: string;
  result: string;
  processed_at: string | null;
}

/**
 * HTTP 边界接收 /callback/dingtalk/stream 后由本服务落库去重并转标准事件。
 * 实际 WebSocket 客户端未引入；当前不访问外网，也未真实联调。
 */
export class DingtalkStreamEventService {
  private readonly deps: {
      db: GuardedDatabase;
      config: AppConfig;
  };

  constructor(deps: { db: GuardedDatabase; config: AppConfig }) {
    this.deps = deps;
  }

  async process(input: DingtalkStreamEvent): Promise<{ status: "applied" | "duplicate" | "ignored" }> {
    if (input.corpId !== this.deps.config.dingtalkCorpId) {
      throw new AppError("DINGTALK_CORP_MISMATCH", 403, "钉钉组织不匹配");
    }

    return withTenant(this.deps.config.tenantId, () =>
      this.deps.db.transaction(async (tx) => {
        const inserted = await tx.query<{ event_id: string }>(
          `insert into dingtalk_event
             (event_id, tenant_id, corp_id, event_type, user_id, version, result)
           values ($1, $2, $3, $4, $5, $6, 'pending')
           on conflict (event_id) do nothing
           returning event_id`,
          [
            input.eventId,
            this.deps.config.tenantId,
            input.corpId,
            input.eventType,
            input.userId ?? null,
            input.version ?? null,
          ],
        );
        if (inserted.length === 0) {
          const rows = await tx.query<ExistingEventRow>(
            `select event_id, result, processed_at
               from dingtalk_event
              where event_id = $1 and tenant_id = $2`,
            [input.eventId, this.deps.config.tenantId],
          );
          return { status: rows[0]?.result === "applied" ? "duplicate" : "ignored" };
        }

        let status: "applied" | "ignored" = "ignored";
        if (input.userId && (input.eventType === "user_leave_org" || input.eventType === "user_removed")) {
          const updated = await tx.query<{ person_id: string }>(
            `update person p
                set status = 'disabled', updated_at = now()
               from external_identity ei
              where ei.person_id = p.person_id
                and ei.tenant_id = $1
                and p.tenant_id = $1
                and ei.source_system = 'dingtalk'
                and ei.id_type = 'user_id'
                and ei.external_scope = $2
                and ei.external_id_norm = $3
              returning p.person_id`,
            [this.deps.config.tenantId, input.corpId, input.userId],
          );
          status = "applied";
          await writeAudit(tx, this.deps.config.tenantId, {
            actorPersonId: updated[0]?.person_id ?? null,
            action: "person.disable",
            resourceType: "person",
            resourceId: updated[0]?.person_id ?? input.userId,
            result: "allow",
            reasonCode: input.eventType,
            sourceIp: null,
            userAgent: "dingtalk-stream",
            detail: { eventId: input.eventId, sourceSystem: "dingtalk" },
          });
        }

        await tx.query(
          `update dingtalk_event
              set result = $1, processed_at = now(), detail = $2::jsonb
            where event_id = $3 and tenant_id = $4`,
          [status, JSON.stringify({ standardEvent: "identity.disabled" }), input.eventId, this.deps.config.tenantId],
        );
        return { status };
      }),
    );
  }
}
