import type { AppConfig } from "../config.ts";
import type { GuardedDatabase, Queryable } from "../store/db.ts";
import { newId, withTenant } from "../store/db.ts";
import { translateDbError } from "../store/errors.ts";
import { AppError } from "../domain/errors.ts";
import { hashPhone, maskPhone, normalizePhone } from "../domain/phone.ts";
import { writeAudit } from "./auditStore.ts";
import type { RequestMeta } from "./identityDirectory.ts";
import type { PendingDerivedLogin, StudentLoginService } from "./studentLoginService.ts";

export interface PhoneChangeRecord {
  changeId: string;
  personId: string;
  status: "pending" | "approved" | "rejected" | "cancelled";
  newPhoneMasked: string;
  requestedAt: Date;
}

/**
 * 手机号换绑（docs/登录与账号设计.md §7.2 + AC-06）。
 *
 * 与设计文档的一处**有意偏离**：§7.2 提到「换号期间新旧号短暂并存」，
 * 本实现不做双号并存登录。理由是 AC-06 是安全红线——旧号一旦被运营商回收，
 * 保留它的登录能力就等于把账号交给陌生人。用户不会被锁在外面，因为
 * 管理员核验通过后新号立即生效，不需要等旧号失效。
 *
 * 本期核验方式为管理员人工核验（SMS_ENABLED=false）。
 */
export class PhoneChangeService {
  private readonly db: GuardedDatabase;
  private readonly config: AppConfig;
  private readonly studentLogins: StudentLoginService | null;

  constructor(deps: {
    db: GuardedDatabase;
    config: AppConfig;
    /** 有学生派生登录名时需要级联；未注入时换号不影响学生登录名。 */
    studentLogins?: StudentLoginService;
  }) {
    this.db = deps.db;
    this.config = deps.config;
    this.studentLogins = deps.studentLogins ?? null;
  }

  async request(input: {
    personId: string;
    newPhone: string;
    meta: RequestMeta;
  }): Promise<PhoneChangeRecord> {
    const normalized = normalizePhone(input.newPhone);
    const newHash = hashPhone(normalized, this.config.phonePepper);
    const newMasked = maskPhone(normalized);

    try {
      return await withTenant(this.config.tenantId, () =>
        this.db.transaction(async (tx) => {
          const person = await tx.query<{
            person_id: string;
            phone_hash: string | null;
            phone_masked: string | null;
            status: string;
          }>(
            `select person_id, phone_hash, phone_masked, status
               from person where person_id = $1 and tenant_id = $2`,
            [input.personId, this.config.tenantId],
          );
          const row = person[0];
          if (!row || row.status !== "active") {
            throw new AppError("PERSON_NOT_FOUND", 404, "账号不存在");
          }
          if (row.phone_hash === newHash) {
            throw new AppError("PHONE_UNCHANGED", 400, "新手机号与当前手机号相同");
          }

          const taken = await tx.query(
            `select 1 from person
              where tenant_id = $1 and phone_hash = $2 and person_id <> $3`,
            [this.config.tenantId, newHash, input.personId],
          );
          if (taken.length > 0) {
            throw new AppError("PHONE_IN_USE", 409, "该手机号已被使用");
          }

          const changeId = newId();
          // 换号会影响该家长名下 P2 学生的派生登录名（`家长号.序号`）。
          // 这里用新号明文预计算好，审批通过时直接应用——系统任何地方都不存明文。
          const pendingDerived = this.studentLogins
            ? await this.studentLogins.previewDerivedLogins(tx, input.personId, normalized)
            : [];

          const inserted = await tx.query<{ requested_at: Date }>(
            `insert into phone_change
               (change_id, tenant_id, person_id, old_phone_hash, old_phone_masked,
                new_phone_hash, new_phone_masked, status, requested_ip, pending_derived_logins)
             values ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9::jsonb)
             returning requested_at`,
            [
              changeId,
              this.config.tenantId,
              input.personId,
              row.phone_hash,
              row.phone_masked,
              newHash,
              newMasked,
              input.meta.sourceIp,
              JSON.stringify(pendingDerived),
            ],
          );

          await writeAudit(tx, this.config.tenantId, {
            actorPersonId: input.personId,
            action: "phone_change.requested",
            resourceType: "phone_change",
            resourceId: changeId,
            result: "allow",
            sourceIp: input.meta.sourceIp,
            userAgent: input.meta.userAgent,
            // 只记脱敏串，不记明文与新号哈希
            detail: { oldPhone: row.phone_masked, newPhone: newMasked },
          });

          return {
            changeId,
            personId: input.personId,
            status: "pending" as const,
            newPhoneMasked: newMasked,
            requestedAt: inserted[0]?.requested_at ?? new Date(),
          };
        }),
      );
    } catch (error) {
      translateDbError(error);
    }
  }

  async approve(input: {
    changeId: string;
    actorPersonId: string;
    reason?: string | null;
    meta: RequestMeta;
  }): Promise<{ personId: string; phoneMasked: string; changeId: string }> {
    try {
      return await withTenant(this.config.tenantId, () =>
        this.db.transaction(async (tx) => {
          const claimed = await tx.query<{
            person_id: string;
            old_phone_hash: string | null;
            old_phone_masked: string | null;
            new_phone_hash: string;
            new_phone_masked: string;
            pending_derived_logins: unknown;
          }>(
            `update phone_change
                set status = 'approved', decided_by = $2, decided_at = now(), decision_reason = $3
              where change_id = $1 and tenant_id = $4 and status = 'pending'
              returning person_id, old_phone_hash, old_phone_masked, new_phone_hash, new_phone_masked,
                        pending_derived_logins`,
            [input.changeId, input.actorPersonId, input.reason ?? null, this.config.tenantId],
          );
          const change = claimed[0];
          if (!change) throw await this.explainMissing(tx, input.changeId);

          // 申请后手机号又被改过：以数据库当前值为准，拒绝这次审批，
          // 避免用旧快照把中间发生的变更覆盖掉。
          const current = await tx.query<{ phone_hash: string | null }>(
            `select phone_hash from person
              where person_id = $1 and tenant_id = $2 and status = 'active'`,
            [change.person_id, this.config.tenantId],
          );
          const person = current[0];
          if (!person) throw new AppError("PERSON_NOT_FOUND", 404, "账号不存在");
          if (person.phone_hash !== change.old_phone_hash) {
            throw new AppError(
              "PHONE_CHANGED_SINCE_REQUEST",
              409,
              "手机号在申请后已变更，请重新提交",
            );
          }

          await tx.query(
            `update person
                set phone_hash = $1, phone_masked = $2, phone_verified_at = now(), updated_at = now()
              where person_id = $3 and tenant_id = $4`,
            [change.new_phone_hash, change.new_phone_masked, change.person_id, this.config.tenantId],
          );

          // 级联：把申请时预计算的学生派生登录名应用到学生 person。
          // 冲突（新号.序号 已被占用）会让唯一索引报错、整个事务回滚，换号失败。
          const pendingDerived = parsePendingDerived(change.pending_derived_logins);
          const cascaded =
            this.studentLogins && pendingDerived.length > 0
              ? await this.studentLogins.applyDerivedLogins(tx, pendingDerived)
              : 0;

          await writeAudit(tx, this.config.tenantId, {
            actorPersonId: input.actorPersonId,
            action: "phone_change.approved",
            resourceType: "phone_change",
            resourceId: input.changeId,
            result: "allow",
            sourceIp: input.meta.sourceIp,
            userAgent: input.meta.userAgent,
            detail: {
              personId: change.person_id,
              oldPhone: change.old_phone_masked,
              newPhone: change.new_phone_masked,
              cascadedStudentLogins: cascaded,
            },
          });

          return {
            changeId: input.changeId,
            personId: change.person_id,
            phoneMasked: change.new_phone_masked,
          };
        }),
      );
    } catch (error) {
      translateDbError(error);
    }
  }

  async reject(input: {
    changeId: string;
    actorPersonId: string;
    reason?: string | null;
    meta: RequestMeta;
  }): Promise<{ changeId: string }> {
    return withTenant(this.config.tenantId, () =>
      this.db.transaction(async (tx) => {
        const rejected = await tx.query<{ person_id: string }>(
          `update phone_change
              set status = 'rejected', decided_by = $2, decided_at = now(), decision_reason = $3
            where change_id = $1 and tenant_id = $4 and status = 'pending'
            returning person_id`,
          [input.changeId, input.actorPersonId, input.reason ?? null, this.config.tenantId],
        );
        const row = rejected[0];
        if (!row) throw await this.explainMissing(tx, input.changeId);

        await writeAudit(tx, this.config.tenantId, {
          actorPersonId: input.actorPersonId,
          action: "phone_change.rejected",
          resourceType: "phone_change",
          resourceId: input.changeId,
          result: "deny",
          reasonCode: "ADMIN_REJECTED",
          sourceIp: input.meta.sourceIp,
          userAgent: input.meta.userAgent,
          detail: { personId: row.person_id },
        });
        return { changeId: input.changeId };
      }),
    );
  }

  async pendingFor(personId: string): Promise<PhoneChangeRecord | null> {
    return withTenant(this.config.tenantId, () =>
      this.db.transaction(async (tx) => {
        const rows = await tx.query<{
          change_id: string;
          person_id: string;
          status: PhoneChangeRecord["status"];
          new_phone_masked: string;
          requested_at: Date;
        }>(
          `select change_id, person_id, status, new_phone_masked, requested_at
             from phone_change
            where tenant_id = $1 and person_id = $2 and status = 'pending'`,
          [this.config.tenantId, personId],
        );
        const row = rows[0];
        if (!row) return null;
        return {
          changeId: row.change_id,
          personId: row.person_id,
          status: row.status,
          newPhoneMasked: row.new_phone_masked,
          requestedAt: row.requested_at,
        };
      }),
    );
  }

  private async explainMissing(tx: Queryable, changeId: string): Promise<AppError> {
    const rows = await tx.query<{ status: string }>(
      `select status from phone_change where change_id = $1 and tenant_id = $2`,
      [changeId, this.config.tenantId],
    );
    const row = rows[0];
    if (!row) return new AppError("PHONE_CHANGE_NOT_FOUND", 404, "换号申请不存在");
    return new AppError(
      "PHONE_CHANGE_ALREADY_DECIDED",
      409,
      `换号申请已处理（${row.status}）`,
    );
  }
}

/** jsonb 里存的是 [{personId, phoneHash, phoneMasked}]，逐条校验形状后再用。 */
function parsePendingDerived(value: unknown): PendingDerivedLogin[] {
  if (!Array.isArray(value)) return [];
  const entries: PendingDerivedLogin[] = [];
  for (const item of value) {
    if (
      item !== null &&
      typeof item === "object" &&
      typeof (item as PendingDerivedLogin).personId === "string" &&
      typeof (item as PendingDerivedLogin).phoneHash === "string" &&
      typeof (item as PendingDerivedLogin).phoneMasked === "string"
    ) {
      entries.push(item as PendingDerivedLogin);
    }
  }
  return entries;
}
