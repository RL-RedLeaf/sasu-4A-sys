import type { Queryable } from "../store/db.ts";
import { withTenant } from "../store/db.ts";
import type { AppConfig } from "../config.ts";
import type { GuardedDatabase } from "../store/db.ts";
import { writeAudit } from "./auditStore.ts";

export interface ExternalIdentityRef {
  sourceSystem: "dingtalk" | "wechat";
  idType: "user_id" | "union_id";
  externalScope: string;
  externalId: string;
}

interface PersonRow {
  person_id: string;
}

/**
 * 来源无关的外部身份解析。调用方必须先把钉钉 / 微信的专有标识
 * 折算成 external_identity 四位组，核心层不认识 corpId / unionId / openid。
 */
export class ExternalIdentityDirectory {
  private readonly deps: { db: GuardedDatabase; config: AppConfig };

  constructor(deps: { db: GuardedDatabase; config: AppConfig }) {
    this.deps = deps;
  }

  async resolve(
    identity: ExternalIdentityRef,
    meta: { sourceIp: string | null; userAgent: string | null },
  ): Promise<{ personId: string } | null> {
    return withTenant(this.deps.config.tenantId, () =>
      this.deps.db.transaction(async (tx) => {
        const rows = await tx.query<PersonRow>(
          `select ei.person_id
             from external_identity ei
             join person p on p.person_id = ei.person_id
            where ei.tenant_id = $1
              and ei.source_system = $2
              and ei.id_type = $3
              and ei.external_scope = $4
              and ei.external_id_norm = $5
              and ei.status = 'active'
              and p.status = 'active'`,
          [
            this.deps.config.tenantId,
            identity.sourceSystem,
            identity.idType,
            identity.externalScope,
            identity.externalId,
          ],
        );
        const row = rows[0];
        await writeAudit(
          tx,
          this.deps.config.tenantId,
          {
            actorPersonId: row?.person_id ?? null,
            action: "identity.resolve",
            resourceType: "external_identity",
            resourceId: `${identity.sourceSystem}:${identity.idType}:${identity.externalScope}`,
            result: row ? "allow" : "deny",
            reasonCode: row ? null : "IDENTITY_NOT_BOUND",
            sourceIp: meta.sourceIp,
            userAgent: meta.userAgent,
            detail: {
              sourceSystem: identity.sourceSystem,
              idType: identity.idType,
              externalScope: identity.externalScope,
            },
          },
        );
        return row ? { personId: row.person_id } : null;
      }),
    );
  }

  async disablePerson(
    personId: string,
    meta: { sourceIp: string | null; userAgent: string | null; reasonCode: string },
  ): Promise<void> {
    await withTenant(this.deps.config.tenantId, () =>
      this.deps.db.transaction(async (tx: Queryable) => {
        await tx.query(
          `update person set status = 'disabled', updated_at = now()
            where person_id = $1 and tenant_id = $2 and status <> 'disabled'`,
          [personId, this.deps.config.tenantId],
        );
        await writeAudit(tx, this.deps.config.tenantId, {
          actorPersonId: personId,
          action: "person.disable",
          resourceType: "person",
          resourceId: personId,
          result: "allow",
          reasonCode: meta.reasonCode,
          sourceIp: meta.sourceIp,
          userAgent: meta.userAgent,
          detail: { source: "connector_event" },
        });
      }),
    );
  }
}
