import { createHash, randomBytes } from "node:crypto";
import type { Database, GuardedDatabase, Transactional } from "../store/db.ts";
import { withTenant } from "../store/db.ts";
import type { AppConfig } from "../config.ts";
import { AppError } from "../domain/errors.ts";
import { writeAudit } from "./auditStore.ts";

export interface LoginTicketIssueInput {
  sourceSystem: string;
  personId: string;
  meta: { sourceIp: string | null; userAgent: string | null };
}

export interface LoginTicketRedeemInput {
  ticket: string;
  meta: { sourceIp: string | null; userAgent: string | null };
}

export interface LoginTicketRedeemResult {
  personId: string;
  tenantId: string;
  authEpoch: number;
}

interface TicketRow {
  status: "redeemed" | "replay" | "expired" | "not_found";
  source_system: string;
  person_id: string | null;
  tenant_id: string | null;
  expires_at: Date | null;
  used_at: Date | null;
}

/**
 * 一次性登录票证：等价于认领码，但由 connector 在身份解析成功后签发。
 *
 * Keycloak 不信任查询参数里的 person_id / tenant_id；它只能拿明文 ticket
 * 到内部接口兑换。兑换成功后，Keycloak 才继续创建自己的认证会话。
 */
export class LoginTicketService {
  private readonly deps: {
    db: GuardedDatabase;
    rawDb: Database;
    config: AppConfig;
    databaseRole?: string;
    now?: () => number;
  };

  constructor(deps: {
    db: GuardedDatabase;
    rawDb: Database;
    config: AppConfig;
    databaseRole?: string;
    now?: () => number;
  }) {
    this.deps = deps;
  }

  async issue(input: LoginTicketIssueInput): Promise<{ ticket: string }> {
    if (!input.sourceSystem.trim()) throw new AppError("BAD_REQUEST", 400, "sourceSystem is required");
    const ticket = randomBytes(32).toString("base64url");
    const ticketHash = this.hash(ticket);
    const createdAt = new Date(this.now());
    const expiresAt = new Date(createdAt.getTime() + 60_000);

    const audit = (tx: Parameters<Parameters<GuardedDatabase["transaction"]>[0]>[0]) =>
      writeAudit(tx, this.deps.config.tenantId, {
        actorPersonId: input.personId,
        action: "login_ticket.issue",
        resourceType: "login_ticket",
        resourceId: input.sourceSystem,
        result: "allow",
        sourceIp: input.meta.sourceIp,
        userAgent: input.meta.userAgent,
        detail: { sourceSystem: input.sourceSystem, ttlSeconds: 60 },
      });

    await withTenant(this.deps.config.tenantId, () =>
      this.deps.db.transaction(async (tx) => {
        const person = await tx.query<{ person_id: string; status: string }>(
          `select person_id, status from person
            where person_id = $1 and tenant_id = $2`,
          [input.personId.toLowerCase(), this.deps.config.tenantId],
        );
        if (person.length !== 1 || person[0]!.status !== "active") {
          throw new AppError("PERSON_NOT_FOUND", 404, "账号不存在");
        }

        await tx.query(
          `insert into login_ticket
             (source_system, ticket_hash, person_id, tenant_id, expires_at, used_at, created_at)
           values ($1, $2, $3, $4, $5::timestamptz, null, $6::timestamptz)`,
          [
            input.sourceSystem,
            ticketHash,
            input.personId.toLowerCase(),
            this.deps.config.tenantId,
            expiresAt,
            createdAt,
          ],
        );

        await audit(tx);
      }),
    );

    return { ticket };
  }

  async redeem(input: LoginTicketRedeemInput): Promise<LoginTicketRedeemResult> {
    if (!input.ticket.trim()) throw new AppError("BAD_REQUEST", 400, "ticket is required");
    const ticketHash = this.hash(input.ticket);
    const outcome = await this.deps.rawDb.transaction(async (tx: Transactional) => {
      await tx.query(`set local role ${this.databaseRole()}`);
      const rows = await tx.query<TicketRow>(
        `select status, source_system, person_id, tenant_id, expires_at, used_at
           from redeem_login_ticket($1, $2::timestamptz)`,
        [ticketHash, new Date(this.now())],
      );
      const row = rows[0];
      if (!row || row.status === "not_found") return null;

      const tenantId = row.tenant_id!;
      const personId = row.person_id!;
      await tx.query("select set_config('app.tenant_id', $1, true)", [tenantId]);

      if (row.status !== "redeemed") {
        await writeAudit(tx, tenantId, {
          actorPersonId: personId,
          action: row.status === "replay" ? "login_ticket.replay" : "login_ticket.redeem",
          resourceType: "login_ticket",
          resourceId: row.source_system,
          result: "deny",
          reasonCode:
            row.status === "replay" ? "LOGIN_TICKET_REPLAY" : "LOGIN_TICKET_EXPIRED",
          sourceIp: input.meta.sourceIp,
          userAgent: input.meta.userAgent,
          detail: { sourceSystem: row.source_system },
        });
        return null;
      }

      const person = await tx.query<{ person_id: string; auth_epoch: string }>(
        `select person_id, auth_epoch from person
          where person_id = $1 and tenant_id = $2 and status = 'active'`,
        [personId, tenantId],
      );
      if (person.length !== 1) {
        await writeAudit(tx, tenantId, {
          actorPersonId: personId,
          action: "login_ticket.redeem",
          resourceType: "login_ticket",
          resourceId: row.source_system,
          result: "deny",
          reasonCode: "PERSON_DISABLED",
          sourceIp: input.meta.sourceIp,
          userAgent: input.meta.userAgent,
          detail: { sourceSystem: row.source_system },
        });
        return null;
      }

      await writeAudit(tx, tenantId, {
        actorPersonId: personId,
        action: "login_ticket.redeem",
        resourceType: "login_ticket",
        resourceId: row.source_system,
        result: "allow",
        sourceIp: input.meta.sourceIp,
        userAgent: input.meta.userAgent,
        detail: { sourceSystem: row.source_system },
      });

      return {
        personId: person[0]!.person_id,
        tenantId,
        authEpoch: Number(person[0]!.auth_epoch),
      };
    });

    if (!outcome) throw this.invalid();
    return outcome;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private hash(ticket: string): string {
    return createHash("sha256").update(ticket).digest("hex");
  }

  private databaseRole(): string {
    const role = this.deps.databaseRole ?? this.deps.config.databaseRole;
    if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(role)) {
      throw new Error(`unsafe role name: ${role}`);
    }
    return `"${role}"`;
  }

  private invalid(): AppError {
    return new AppError("LOGIN_TICKET_INVALID", 410, "登录票证无效或已过期");
  }
}
