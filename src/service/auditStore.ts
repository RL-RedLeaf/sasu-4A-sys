import type { Queryable } from "../store/db.ts";
import { newId } from "../store/db.ts";
import type { PersonaType } from "../domain/persona.ts";

export type AuditResult = "allow" | "deny" | "error";

export interface AuditEvent {
  actorPersonId?: string | null;
  actorLabel?: string | null;
  action: string;
  resourceType?: string | null;
  resourceId?: string | null;
  personaType?: PersonaType | null;
  result: AuditResult;
  reasonCode?: string | null;
  sourceIp?: string | null;
  userAgent?: string | null;
  detail?: Record<string, unknown>;
}

/**
 * 审计写入必须与业务同事务：业务回滚了，审计也不该留下"成功"记录。
 * detail 里禁止放 token / secret / 手机号明文（调用方负责）。
 */
export async function writeAudit(
  tx: Queryable,
  tenantId: string,
  event: AuditEvent,
): Promise<string> {
  const eventId = newId();
  await tx.query(
    `insert into audit_log
       (event_id, tenant_id, actor_person_id, actor_label, action, resource_type,
        resource_id, persona_type, result, reason_code, source_ip, user_agent, detail)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::inet, $12, $13::jsonb)`,
    [
      eventId,
      tenantId,
      event.actorPersonId ?? null,
      event.actorLabel ?? null,
      event.action,
      event.resourceType ?? null,
      event.resourceId ?? null,
      event.personaType ?? null,
      event.result,
      event.reasonCode ?? null,
      event.sourceIp ?? null,
      event.userAgent ?? null,
      JSON.stringify(event.detail ?? {}),
    ],
  );
  return eventId;
}
