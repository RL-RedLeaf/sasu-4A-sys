import type { AppConfig } from "../config.ts";
import type { GuardedDatabase, Queryable } from "../store/db.ts";
import { newId, withTenant } from "../store/db.ts";
import { translateDbError } from "../store/errors.ts";
import { AppError } from "../domain/errors.ts";
import { hashLogin, maskLogin, normalizeLogin, normalizePhone } from "../domain/phone.ts";
import { writeAudit } from "./auditStore.ts";
import type { RequestMeta } from "./identityDirectory.ts";
import { RateLimiter } from "./rateLimiter.ts";

export interface DerivedLogin {
  loginName: string;
  slot: number;
  personId: string;
}

/** 预计算出来的一条派生登录名，存进 phone_change.pending_derived_logins。 */
export interface PendingDerivedLogin {
  personId: string;
  phoneHash: string;
  phoneMasked: string;
}

export type ResolveStudentLoginResult =
  | { mode: "self"; loginName: string }
  | { mode: "family"; loginName: string }
  | { mode: "need_name" };

const SOURCE_SYSTEM = "login";
const ID_TYPE_DERIVED = "derived_slot";
const MAX_SLOT = 99;

/**
 * 学生派生登录名（P2）：`家长手机号.序号`。
 *
 * **核心约束：系统不保存家长号明文，只存 HMAC。** 所以任何"拼出派生登录名"的
 * 动作都必须发生在"手里有明文"的那一刻：
 *
 * | 场景 | 明文来源 | 处理 |
 * |---|---|---|
 * | 建号（derive） | 管理员从班级清单输入 | 立即算好写库 |
 * | 家长换号（request） | 用户输入的新号 | **预计算**存进 phone_change，审批时应用 |
 * | 学生入口解析（resolve） | 用户输入的家长号 | 用输入值 + 库里的 slot 重拼 |
 *
 * 任何一处都不需要长期保存明文。
 */
export class StudentLoginService {
  private readonly db: GuardedDatabase;
  private readonly config: AppConfig;
  private readonly limiter: RateLimiter;

  constructor(deps: { db: GuardedDatabase; config: AppConfig; limiter?: RateLimiter }) {
    this.db = deps.db;
    this.config = deps.config;
    this.limiter = deps.limiter ?? new RateLimiter();
  }

  /**
   * 为一个无本人手机号的学生分配派生登录名（建号时调用）。
   * 入参是 `student_id`（管理端拿得到的就是学籍表主键，不暴露 person_id）。
   * 学生已有登录名时返回 409，不覆盖。
   */
  async derive(input: {
    studentId: string;
    guardianPhone: string;
    actorPersonId: string;
    meta: RequestMeta;
  }): Promise<DerivedLogin> {
    const guardianPhone = normalizePhone(input.guardianPhone);

    try {
      return await withTenant(this.config.tenantId, () =>
        this.db.transaction(async (tx) => {
          const student = await this.findStudent(tx, input.studentId);
          if (!student) throw new AppError("STUDENT_NOT_FOUND", 404, "学生档案不存在");
          if (student.phone_hash) {
            throw new AppError(
              "LOGIN_NAME_EXISTS",
              409,
              "该学生已有登录名（本人手机号或已派生），不能重复分配",
            );
          }

          const guardian = await this.findGuardianByPhone(tx, student.student_id, guardianPhone);
          if (!guardian) {
            throw new AppError("GUARDIAN_MISMATCH", 403, "该手机号不是此学生的监护人");
          }

          const slot = await this.allocateSlot(tx, guardian.person_id, guardianPhone);
          const loginName = `${guardianPhone}.${slot}`;

          await tx.query(
            `update person
                set phone_hash = $1, phone_masked = $2, updated_at = now()
              where person_id = $3 and tenant_id = $4`,
            [
              hashLogin(loginName, this.config.phonePepper),
              maskLogin(loginName),
              student.person_id,
              this.config.tenantId,
            ],
          );

          await tx.query(
            `insert into external_identity
               (external_identity_id, tenant_id, person_id, source_system, id_type,
                external_scope, external_id_norm, source_batch_id)
             values ($1, $2, $3, $4, $5, $6, $7, 'derive-login')`,
            [
              newId(),
              this.config.tenantId,
              student.person_id,
              SOURCE_SYSTEM,
              ID_TYPE_DERIVED,
              guardian.person_id,
              String(slot),
            ],
          );

          await writeAudit(tx, this.config.tenantId, {
            actorPersonId: input.actorPersonId,
            action: "student_login.derived",
            resourceType: "person",
            resourceId: student.person_id,
            result: "allow",
            sourceIp: input.meta.sourceIp,
            userAgent: input.meta.userAgent,
            detail: {
              studentId: input.studentId,
              slot,
              guardianPersonId: guardian.person_id,
              loginMasked: maskLogin(loginName),
            },
          });

          return { loginName, slot, personId: student.person_id };
        }),
      );
    } catch (error) {
      translateDbError(error);
    }
  }

  /**
   * 学生入口解析：输入家长号（可选学生姓名），返回可直接带进 Keycloak 的登录名。
   * 不返回 person_id / student_id / 班级；失败统一 404。
   */
  async resolve(input: {
    phone: string;
    studentName?: string | null;
    meta: RequestMeta;
  }): Promise<ResolveStudentLoginResult> {
    const normalized = normalizeLogin(input.phone);
    if (normalized.slot !== null) {
      throw new AppError("BAD_REQUEST", 400, "请只输入手机号，不要带后缀");
    }
    const phoneHash = hashLogin(normalized.key, this.config.phonePepper);
    const wantedName = input.studentName ? normalizeName(input.studentName) : null;
    this.assertNotThrottled(phoneHash, input.meta.sourceIp);

    try {
      const result = await withTenant(this.config.tenantId, () =>
        this.db.transaction(async (tx) => {
          const rows = await tx.query<{
            person_id: string;
            has_student: boolean;
            has_guardian: boolean;
          }>(
            `select p.person_id,
                    exists (
                      select 1 from persona pa
                       where pa.person_id = p.person_id and pa.type = 'student' and pa.status = 'active'
                    ) as has_student,
                    exists (
                      select 1 from persona pa
                       where pa.person_id = p.person_id and pa.type = 'guardian' and pa.status = 'active'
                    ) as has_guardian
               from person p
              where p.tenant_id = $1 and p.phone_hash = $2 and p.status = 'active'`,
            [this.config.tenantId, phoneHash],
          );
          const person = rows[0];
          if (!person) throw this.notFound();

          // 学生本人用自己的号：登录名就是输入的号，无后缀
          if (person.has_student) {
            return { mode: "self" as const, loginName: normalized.phone };
          }
          if (!person.has_guardian) throw this.notFound();

          // 家长号：只在「已派生」的学生里找（有本人号的学生不在此列）
          const children = await tx.query<{ person_id: string; display_name: string; slot: string }>(
            `select ei.person_id, s.display_name, ei.external_id_norm as slot
               from external_identity ei
               join persona pa on pa.person_id = ei.person_id and pa.type = 'student' and pa.status = 'active'
               join student s on s.persona_id = pa.persona_id
              where ei.tenant_id = $1
                and ei.source_system = $2
                and ei.id_type = $3
                and ei.external_scope = $4
                and ei.status = 'active'
              order by ei.external_id_norm`,
            [this.config.tenantId, SOURCE_SYSTEM, ID_TYPE_DERIVED, person.person_id],
          );

          if (children.length === 0) throw this.notFound();
          if (!wantedName) return { mode: "need_name" as const };

          const matched = children.find((child) => normalizeName(child.display_name) === wantedName);
          if (!matched) throw this.notFound();

          return { mode: "family" as const, loginName: `${normalized.phone}.${matched.slot}` };
        }),
      );
      this.limiter.reset(`student-resolve:phone:${phoneHash}`);
      return result;
    } catch (error) {
      // 只有「查不到」计入失败次数；参数错误（400）不消耗配额
      if (error instanceof AppError && error.httpStatus === 404) {
        this.recordFailure(phoneHash, input.meta.sourceIp);
      }
      throw error;
    }
  }

  /**
   * 换号申请时预计算：用新号明文算出该家长名下所有派生登录名的新值。
   * **不写库**，由调用方存进 phone_change.pending_derived_logins。
   */
  async previewDerivedLogins(
    tx: Queryable,
    guardianPersonId: string,
    newPhone: string,
  ): Promise<PendingDerivedLogin[]> {
    const rows = await tx.query<{ person_id: string; slot: string }>(
      `select person_id, external_id_norm as slot
         from external_identity
        where tenant_id = $1
          and source_system = $2
          and id_type = $3
          and external_scope = $4
          and status = 'active'`,
      [this.config.tenantId, SOURCE_SYSTEM, ID_TYPE_DERIVED, guardianPersonId],
    );

    return rows.map((row) => {
      const loginName = `${newPhone}.${row.slot}`;
      return {
        personId: row.person_id,
        phoneHash: hashLogin(loginName, this.config.phonePepper),
        phoneMasked: maskLogin(loginName),
      };
    });
  }

  /** 审批通过时应用预计算结果。必须在调用方事务内执行。 */
  async applyDerivedLogins(tx: Queryable, entries: PendingDerivedLogin[]): Promise<number> {
    for (const entry of entries) {
      await tx.query(
        `update person
            set phone_hash = $1, phone_masked = $2, updated_at = now()
          where person_id = $3 and tenant_id = $4`,
        [entry.phoneHash, entry.phoneMasked, entry.personId, this.config.tenantId],
      );
    }
    return entries.length;
  }

  private async findStudent(
    tx: Queryable,
    studentId: string,
  ): Promise<{ student_id: string; person_id: string; phone_hash: string | null } | null> {
    const rows = await tx.query<{
      student_id: string;
      person_id: string;
      phone_hash: string | null;
    }>(
      `select s.student_id, pa.person_id, p.phone_hash
         from student s
         join persona pa on pa.persona_id = s.persona_id
         join person p on p.person_id = pa.person_id
        where s.student_id = $1
          and s.tenant_id = $2
          and pa.type = 'student'
          and pa.status = 'active'
          and p.status = 'active'`,
      [studentId, this.config.tenantId],
    );
    return rows[0] ?? null;
  }

  /** 校验该手机号确实是此学生的有效监护人。 */
  private async findGuardianByPhone(
    tx: Queryable,
    studentId: string,
    guardianPhone: string,
  ): Promise<{ person_id: string } | null> {
    const phoneHash = hashLogin(guardianPhone, this.config.phonePepper);
    const rows = await tx.query<{ person_id: string }>(
      `select p.person_id
         from guardian_relation gr
         join persona pa on pa.persona_id = gr.guardian_persona_id
         join person p on p.person_id = pa.person_id
        where gr.tenant_id = $1
          and gr.student_id = $2
          and gr.status = 'active'
          and (gr.valid_to is null or gr.valid_to > now())
          and pa.status = 'active'
          and p.status = 'active'
          and p.phone_hash = $3
        order by gr.created_at, gr.relation_id
        limit 1`,
      [this.config.tenantId, studentId, phoneHash],
    );
    return rows[0] ?? null;
  }

  /**
   * 取下一个可用序号：从该家长已用的最大序号 +1 开始，逐个检查登录名是否
   * 已被占用（防号码回收后的跨家庭碰撞），冲突则顺延。
   */
  private async allocateSlot(
    tx: Queryable,
    guardianPersonId: string,
    guardianPhone: string,
  ): Promise<number> {
    const used = await tx.query<{ max_slot: string | null }>(
      `select max(external_id_norm::int)::text as max_slot from external_identity
        where tenant_id = $1 and source_system = $2 and id_type = $3 and external_scope = $4`,
      [this.config.tenantId, SOURCE_SYSTEM, ID_TYPE_DERIVED, guardianPersonId],
    );
    const start = (used[0]?.max_slot ? Number(used[0].max_slot) : 0) + 1;

    for (let slot = start; slot <= MAX_SLOT; slot += 1) {
      const loginName = `${guardianPhone}.${slot}`;
      const taken = await tx.query(
        `select 1 from person where tenant_id = $1 and phone_hash = $2`,
        [this.config.tenantId, hashLogin(loginName, this.config.phonePepper)],
      );
      if (taken.length === 0) return slot;
    }
    throw new AppError("LOGIN_SLOT_EXHAUSTED", 409, "该手机号可用的登录名序号已用尽");
  }

  private assertNotThrottled(phoneHash: string, ip: string | null): void {
    const phonePolicy = {
      max: this.config.maxFailedPerPhone,
      windowSeconds: this.config.phoneWindowSeconds,
    };
    const ipPolicy = {
      max: this.config.maxFailedPerIp,
      windowSeconds: this.config.ipWindowSeconds,
    };
    if (this.limiter.isBlocked(`student-resolve:phone:${phoneHash}`, phonePolicy)) {
      throw new AppError("TOO_MANY_ATTEMPTS", 429, "尝试次数过多，请稍后再试");
    }
    if (ip && this.limiter.isBlocked(`student-resolve:ip:${ip}`, ipPolicy)) {
      throw new AppError("TOO_MANY_ATTEMPTS", 429, "尝试次数过多，请稍后再试");
    }
  }

  private recordFailure(phoneHash: string, ip: string | null): void {
    const phonePolicy = {
      max: this.config.maxFailedPerPhone,
      windowSeconds: this.config.phoneWindowSeconds,
    };
    const ipPolicy = {
      max: this.config.maxFailedPerIp,
      windowSeconds: this.config.ipWindowSeconds,
    };
    this.limiter.recordFailure(`student-resolve:phone:${phoneHash}`, phonePolicy);
    if (ip) this.limiter.recordFailure(`student-resolve:ip:${ip}`, ipPolicy);
  }

  private notFound(): AppError {
    return new AppError("STUDENT_LOGIN_NOT_FOUND", 404, "手机号或姓名不正确");
  }
}

/** 姓名只作家庭范围内的查找键：全角转半角、去空白、大小写不敏感。 */
function normalizeName(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}
