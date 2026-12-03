import type { AppConfig } from "../config.ts";
import type { GuardedDatabase, Queryable } from "../store/db.ts";
import { withTenant } from "../store/db.ts";
import { translateDbError } from "../store/errors.ts";
import { AppError, forbidden } from "../domain/errors.ts";
import { hashLogin, maskLogin, normalizeLogin } from "../domain/phone.ts";
import { normalizeClaimCode, verifyClaimCode } from "../domain/claimCode.ts";
import { assertPasswordPolicy, hashPassword, verifyPassword } from "../domain/password.ts";
import type { PersonaRef, PersonaType } from "../domain/persona.ts";
import {
  assertGuardianOf,
  findPersonByPhoneHash,
  listChildren,
  listPersonas,
} from "./identityRepo.ts";
import { writeAudit } from "./auditStore.ts";
import type { RateLimiter } from "./rateLimiter.ts";

export interface RequestMeta {
  sourceIp: string | null;
  userAgent: string | null;
}

export interface PersonIdentity {
  personId: string;
  tenantId: string;
  authEpoch: number;
  personas: PersonaRef[];
}

export interface PersonaSelection {
  personId: string;
  tenantId: string;
  authEpoch: number;
  persona: PersonaRef;
  currentStudentId: string | null;
}

export interface PasswordVerification {
  valid: boolean;
  personId: string;
  personas: PersonaRef[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 身份目录 + 策略判定。它不是 IdP：
 *
 * - 不签发任何 token；
 * - 不创建或校验本地 session；
 * - 不保存“当前身份/当前孩子”的权威状态；
 * - 只回答 Keycloak SPI 需要的目录与策略问题。
 *
 * 当前身份和当前孩子由 Keycloak 会话/认证流持有，再通过 protocol mapper
 * 写入 token。broker 侧看到的 claims 永远是“这一次会话的结果”。
 */
export class IdentityDirectory {
  private readonly db: GuardedDatabase;
  private readonly config: AppConfig;
  private readonly limiter: RateLimiter;
  private readonly now: () => number;

  constructor(deps: {
    db: GuardedDatabase;
    config: AppConfig;
    limiter: RateLimiter;
    now?: () => number;
  }) {
    this.db = deps.db;
    this.config = deps.config;
    this.limiter = deps.limiter;
    this.now = deps.now ?? Date.now;
  }

  /**
   * Keycloak 登录页把手机号交给 broker 做登录名查号。
   * 手机号只在这一次调用里出现，不落库、不写日志、不进 token。
   */
  async lookupByLogin(input: { login?: string; phone?: string }): Promise<PersonIdentity | null> {
    const login = (input.login ?? input.phone ?? "").trim();
    if (!login) return null;

    // Keycloak Admin API 按 username 精确查用户时会拿 person_id 回查；
    // 登录页则拿手机号查号。两条路径都不能把 person_id 当手机号做 HMAC。
    if (UUID.test(login)) return this.getPerson(login.toLowerCase());

    let normalizedLogin;
    try {
      normalizedLogin = normalizeLogin(login);
    } catch {
      return null;
    }
    const loginHash = hashLogin(normalizedLogin.key, this.config.phonePepper);
    return withTenant(this.config.tenantId, () =>
      this.db.transaction(async (tx) => {
        const person = await findPersonByPhoneHash(tx, this.config.tenantId, loginHash);
        if (!person || person.status !== "active") return null;
        const personas = await listPersonas(tx, this.config.tenantId, person.person_id);
        return {
          personId: person.person_id,
          tenantId: this.config.tenantId,
          authEpoch: Number(person.auth_epoch),
          personas,
        };
      }),
    );
  }

  async getPerson(personId: string): Promise<PersonIdentity | null> {
    return withTenant(this.config.tenantId, () =>
      this.db.transaction(async (tx) => {
        const rows = await tx.query<{ person_id: string; status: string; auth_epoch: string }>(
          `select person_id, status, auth_epoch from person
            where person_id = $1 and tenant_id = $2`,
          [personId, this.config.tenantId],
        );
        const person = rows[0];
        if (!person || person.status !== "active") return null;
        const personas = await listPersonas(tx, this.config.tenantId, personId);
        return {
          personId: person.person_id,
          tenantId: this.config.tenantId,
          authEpoch: Number(person.auth_epoch),
          personas,
        };
      }),
    );
  }

  /**
   * Keycloak CredentialInputValidator 调用。失败计数与锁定在 credential 表里，
   * 审计只记 person_id 和来源，不记密码。
   */
  async verifyPassword(input: {
    personId: string;
    password: string;
    meta: RequestMeta;
  }): Promise<PasswordVerification> {
    this.assertNotThrottledPerson(input.personId, input.meta.sourceIp);
    const outcome = await withTenant(this.config.tenantId, () =>
      this.db.transaction(async (tx) => {
        const person = await this.findActivePerson(tx, input.personId);
        if (!person) {
          await writeAudit(tx, this.config.tenantId, {
            action: "auth.login",
            result: "deny",
            reasonCode: "BAD_CREDENTIALS",
            sourceIp: input.meta.sourceIp,
            userAgent: input.meta.userAgent,
            detail: { personId: input.personId },
          });
          return null;
        }

        const valid = await this.checkPassword(tx, input.personId, input.password);
        const personas = await listPersonas(tx, this.config.tenantId, input.personId);
        await writeAudit(tx, this.config.tenantId, {
          actorPersonId: input.personId,
          action: "auth.login",
          result: valid ? "allow" : "deny",
          reasonCode: valid ? null : "BAD_CREDENTIALS",
          sourceIp: input.meta.sourceIp,
          userAgent: input.meta.userAgent,
        });
        return valid ? { valid: true, personId: input.personId, personas } : null;
      }),
    );

    if (!outcome) {
      this.recordPasswordFailure(input.personId, input.meta.sourceIp);
      return { valid: false, personId: input.personId, personas: [] };
    }
    this.limiter.reset(`person:${input.personId}`);
    return outcome;
  }

  /** 首次登录：一次性认领码 + 设置密码；不在这里发登录票据或 token。 */
  async claim(input: {
    phone: string;
    claimCode: string;
    password: string;
    meta: RequestMeta;
  }): Promise<PersonIdentity> {
    const normalizedLogin = normalizeLogin(input.phone);
    const loginHash = hashLogin(normalizedLogin.key, this.config.phonePepper);
    this.assertNotThrottledPhone(loginHash, input.meta.sourceIp);
    assertPasswordPolicy(input.password);
    const code = normalizeClaimCode(input.claimCode);

    try {
      const identity = await withTenant(this.config.tenantId, () =>
        this.db.transaction(async (tx) => {
          const person = await findPersonByPhoneHash(tx, this.config.tenantId, loginHash);
          if (!person || person.status !== "active") {
            throw new AppError("CLAIM_REJECTED", 400, "手机号或认领码错误");
          }

          const claim = await this.findUsableClaim(tx, person.person_id, code);
          if (!claim) throw new AppError("CLAIM_REJECTED", 400, "手机号或认领码错误");

          const updated = await tx.query(
            `update claim_code
                set status = 'used', used_at = now(), used_ip = $3::inet
              where claim_id = $1 and tenant_id = $2 and status = 'issued'
              returning claim_id`,
            [claim.claim_id, this.config.tenantId, input.meta.sourceIp],
          );
          if (updated.length === 0) {
            throw new AppError("CLAIM_REJECTED", 400, "手机号或认领码错误");
          }

          const passwordHash = await hashPassword(input.password);
          await tx.query(
            `insert into credential (person_id, tenant_id, password_hash, must_change)
             values ($1, $2, $3, false)
             on conflict (person_id) do update
               set password_hash = excluded.password_hash,
                   must_change = false,
                   failed_count = 0,
                   locked_until = null,
                   updated_at = now()`,
            [person.person_id, this.config.tenantId, passwordHash],
          );
          await tx.query(
            `update person set phone_verified_at = now(), updated_at = now()
              where person_id = $1 and tenant_id = $2`,
            [person.person_id, this.config.tenantId],
          );

          await writeAudit(tx, this.config.tenantId, {
            actorPersonId: person.person_id,
            action: "claim_code.used",
            resourceType: "claim_code",
            resourceId: claim.claim_id,
            result: "allow",
            sourceIp: input.meta.sourceIp,
            userAgent: input.meta.userAgent,
            detail: { batchId: claim.batch_id, phone: maskLogin(normalizedLogin.key) },
          });

          return {
            personId: person.person_id,
            tenantId: this.config.tenantId,
            authEpoch: Number(person.auth_epoch),
            personas: await listPersonas(tx, this.config.tenantId, person.person_id),
          };
        }),
      );
      this.limiter.reset(`phone:${loginHash}`);
      return identity;
    } catch (error) {
      await this.recordClaimFailure(loginHash, input.meta);
      translateDbError(error);
    }
  }

  /**
   * 身份选择结果由 Keycloak 认证流写回会话，broker 只负责校验
   * persona 归属和 guardian → student 关系。
   */
  async resolvePersona(input: {
    personId: string;
    personaId: string;
    studentId?: string | null;
  }): Promise<PersonaSelection> {
    if (!this.config.personaSwitchEnabled) {
      throw new AppError("PERSONA_SWITCH_DISABLED", 400, "当前未开放身份选择");
    }

    return withTenant(this.config.tenantId, () =>
      this.db.transaction(async (tx) => {
        const personas = await listPersonas(tx, this.config.tenantId, input.personId);
        const chosen = personas.find((persona) => persona.personaId === input.personaId);
        if (!chosen) throw forbidden("PERSONA_NOT_OWNED");

        let currentStudentId: string | null = null;
        if (chosen.type === "guardian") {
          if (!this.config.parentPortalEnabled) {
            throw new AppError("PARENT_PORTAL_DISABLED", 403, "家长端尚未开放");
          }
          currentStudentId = await this.resolveCurrentChild(
            tx,
            chosen,
            input.studentId ?? null,
          );
        } else if (input.studentId != null && input.studentId.trim() !== "") {
          throw new AppError("BAD_REQUEST", 400, "非家长身份不能选择当前孩子");
        }
        const authEpoch = await this.currentAuthEpoch(tx, input.personId);
        return {
          personId: input.personId,
          tenantId: this.config.tenantId,
          authEpoch,
          persona: chosen,
          currentStudentId,
        };
      }),
    );
  }

  /**
   * 家长查看孩子列表。currentStudentId 来自 token；这里只校验它
   * 仍在有效 guardian_relation 内，不偷偷改写会话上下文。
   */
  async children(input: {
    personId: string;
    personaId: string;
    currentStudentId: string | null;
  }): Promise<{
    children: Array<{
      studentId: string;
      displayName: string;
      classLabel: string | null;
      current: boolean;
    }>;
  }> {
    return withTenant(this.config.tenantId, () =>
      this.db.transaction(async (tx) => {
        const rows = await tx.query<{ type: PersonaType }>(
          `select type from persona
            where persona_id = $1 and tenant_id = $2 and person_id = $3 and status = 'active'`,
          [input.personaId, this.config.tenantId, input.personId],
        );
        if (rows[0]?.type !== "guardian") throw forbidden("NOT_GUARDIAN_PERSONA");

        const children = await listChildren(
          tx,
          this.config.tenantId,
          input.personaId,
          input.currentStudentId,
        );
        if (
          input.currentStudentId &&
          !children.some((child) => child.studentId === input.currentStudentId)
        ) {
          throw forbidden("FORBIDDEN_RESOURCE");
        }
        return { children };
      }),
    );
  }

  /**
   * 应用数据口径：家长只能看 current_student_id；越权一律 403。
   * 本方法只供业务应用在完成 token 验签后调用，不是 IdP 的授权替代品。
   */
  async authorizeStudentAccess(
    tx: Queryable,
    claims: {
      sub: string;
      tenant_id: string;
      active_persona: PersonaType;
      persona_id: string;
      current_student_id: string | null;
    },
    requestedStudentId: string,
  ): Promise<void> {
    if (claims.active_persona === "guardian") {
      if (claims.current_student_id !== requestedStudentId) {
        throw forbidden("FORBIDDEN_RESOURCE");
      }
      await assertGuardianOf(
        tx,
        claims.tenant_id,
        claims.persona_id,
        requestedStudentId,
      );
      return;
    }
    if (claims.active_persona === "student") {
      // claims.persona_id 是 persona 主键，requestedStudentId 是 student 主键，
      // 两者是不同的 UUID，不能直接比较（v0.1 这里写成 persona_id !== studentId，
      // 结果学生访问自己的数据也 403）。必须按 persona 反查 student_id。
      const rows = await tx.query<{ student_id: string }>(
        `select student_id from student
          where persona_id = $1 and tenant_id = $2 and status = 'enrolled'`,
        [claims.persona_id, claims.tenant_id],
      );
      if (rows[0]?.student_id !== requestedStudentId) throw forbidden("FORBIDDEN_RESOURCE");
      return;
    }
    // staff 访问学生数据由业务应用的授权系统决定，IdP 不替它放行或拒绝。
  }

  private async resolveCurrentChild(
    tx: Queryable,
    persona: PersonaRef,
    requested: string | null,
  ): Promise<string> {
    const children = await listChildren(tx, this.config.tenantId, persona.personaId, null);
    if (children.length === 0) {
      throw new AppError("NO_CHILDREN_BOUND", 403, "账号未关联在校学生");
    }
    if (!requested) {
      if (children.length === 1) return children[0]!.studentId;
      throw new AppError("STUDENT_SELECTION_REQUIRED", 400, "请选择当前查看的孩子");
    }
    if (!children.some((child) => child.studentId === requested)) {
      throw forbidden("FORBIDDEN_RESOURCE");
    }
    return requested;
  }

  private async findActivePerson(
    tx: Queryable,
    personId: string,
  ): Promise<{ person_id: string } | null> {
    const rows = await tx.query<{ person_id: string }>(
      `select person_id from person
        where person_id = $1 and tenant_id = $2 and status = 'active'`,
      [personId, this.config.tenantId],
    );
    return rows[0] ?? null;
  }

  private async currentAuthEpoch(tx: Queryable, personId: string): Promise<number> {
    const rows = await tx.query<{ auth_epoch: string }>(
      `select auth_epoch from person
        where person_id = $1 and tenant_id = $2 and status = 'active'`,
      [personId, this.config.tenantId],
    );
    if (!rows[0]) throw new AppError("PERSON_NOT_FOUND", 404, "账号不存在");
    return Number(rows[0].auth_epoch);
  }

  private async checkPassword(tx: Queryable, personId: string, password: string): Promise<boolean> {
    const rows = await tx.query<{
      password_hash: string;
      locked_until: Date | null;
      failed_count: number;
    }>(
      `select password_hash, locked_until, failed_count
         from credential where person_id = $1 and tenant_id = $2`,
      [personId, this.config.tenantId],
    );
    const credential = rows[0];
    if (!credential) return false;
    if (credential.locked_until && credential.locked_until.getTime() > this.now()) return false;

    const ok = await verifyPassword(credential.password_hash, password);
    if (!ok) {
      await tx.query(
        `update credential
            set failed_count = failed_count + 1,
                locked_until = case
                  when failed_count + 1 >= $3 then now() + ($4 || ' seconds')::interval
                  else locked_until end,
                updated_at = now()
          where person_id = $1 and tenant_id = $2`,
        [personId, this.config.tenantId, this.config.maxFailedPerPhone, this.config.phoneWindowSeconds],
      );
      return false;
    }
    await tx.query(
      `update credential set failed_count = 0, locked_until = null, updated_at = now()
        where person_id = $1 and tenant_id = $2`,
      [personId, this.config.tenantId],
    );
    return true;
  }

  private async findUsableClaim(
    tx: Queryable,
    personId: string,
    normalizedCode: string,
  ): Promise<{ claim_id: string; batch_id: string } | null> {
    const candidates = await tx.query<{
      claim_id: string;
      batch_id: string;
      code_hash: string;
    }>(
      `select claim_id, batch_id, code_hash
         from claim_code
        where tenant_id = $1 and person_id = $2 and status = 'issued' and expires_at > now()`,
      [this.config.tenantId, personId],
    );
    for (const candidate of candidates) {
      if (await verifyClaimCode(normalizedCode, candidate.code_hash)) {
        return { claim_id: candidate.claim_id, batch_id: candidate.batch_id };
      }
    }
    return null;
  }

  private assertNotThrottledPhone(phoneHash: string, ip: string | null): void {
    const phonePolicy = {
      max: this.config.maxFailedPerPhone,
      windowSeconds: this.config.phoneWindowSeconds,
    };
    const ipPolicy = {
      max: this.config.maxFailedPerIp,
      windowSeconds: this.config.ipWindowSeconds,
    };
    if (this.limiter.isBlocked(`phone:${phoneHash}`, phonePolicy)) {
      throw new AppError("TOO_MANY_ATTEMPTS", 429, "尝试次数过多，请稍后再试");
    }
    if (ip && this.limiter.isBlocked(`ip:${ip}`, ipPolicy)) {
      throw new AppError("TOO_MANY_ATTEMPTS", 429, "尝试次数过多，请稍后再试");
    }
  }

  private assertNotThrottledPerson(personId: string, ip: string | null): void {
    const personPolicy = {
      max: this.config.maxFailedPerPhone,
      windowSeconds: this.config.phoneWindowSeconds,
    };
    const ipPolicy = {
      max: this.config.maxFailedPerIp,
      windowSeconds: this.config.ipWindowSeconds,
    };
    if (this.limiter.isBlocked(`person:${personId}`, personPolicy)) {
      throw new AppError("TOO_MANY_ATTEMPTS", 429, "尝试次数过多，请稍后再试");
    }
    if (ip && this.limiter.isBlocked(`ip:${ip}`, ipPolicy)) {
      throw new AppError("TOO_MANY_ATTEMPTS", 429, "尝试次数过多，请稍后再试");
    }
  }

  private recordPasswordFailure(personId: string, ip: string | null): void {
    const personPolicy = {
      max: this.config.maxFailedPerPhone,
      windowSeconds: this.config.phoneWindowSeconds,
    };
    const ipPolicy = {
      max: this.config.maxFailedPerIp,
      windowSeconds: this.config.ipWindowSeconds,
    };
    this.limiter.recordFailure(`person:${personId}`, personPolicy);
    if (ip) this.limiter.recordFailure(`ip:${ip}`, ipPolicy);
  }

  private async recordClaimFailure(phoneHash: string, meta: RequestMeta): Promise<void> {
    const phonePolicy = {
      max: this.config.maxFailedPerPhone,
      windowSeconds: this.config.phoneWindowSeconds,
    };
    const ipPolicy = {
      max: this.config.maxFailedPerIp,
      windowSeconds: this.config.ipWindowSeconds,
    };
    this.limiter.recordFailure(`phone:${phoneHash}`, phonePolicy);
    if (meta.sourceIp) this.limiter.recordFailure(`ip:${meta.sourceIp}`, ipPolicy);
    await withTenant(this.config.tenantId, () =>
      this.db.transaction((tx) =>
        writeAudit(tx, this.config.tenantId, {
          action: "claim_code.rejected",
          result: "deny",
          reasonCode: "BAD_CREDENTIALS",
          sourceIp: meta.sourceIp,
          userAgent: meta.userAgent,
        }),
      ),
    );
  }
}
