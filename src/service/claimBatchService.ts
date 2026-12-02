import type { AppConfig } from "../config.ts";
import type { GuardedDatabase, Queryable } from "../store/db.ts";
import { newId, withTenant } from "../store/db.ts";
import { translateDbError } from "../store/errors.ts";
import { AppError } from "../domain/errors.ts";
import {
  formatClaimCode,
  generateClaimCode,
  hashClaimCode,
  normalizeClaimCode,
} from "../domain/claimCode.ts";
import { writeAudit } from "./auditStore.ts";
import type { RequestMeta } from "./identityDirectory.ts";

export interface ClaimBatchRecipient {
  personId: string;
  classLabels: string[];
  studentNames: string[];
  relations: string[];
  phoneMasked: string;
  /** 明文认领码。只在本次响应里出现一次，库里只有 argon2id 哈希。 */
  claimCode: string;
}

export type ClaimAudience = "guardian" | "student";

export interface ClaimBatchResult {
  batchId: string;
  classScope: string;
  audience: ClaimAudience;
  expiresAt: Date;
  recipients: ClaimBatchRecipient[];
  /** 已有未过期码、本次跳过的人数（避免一个人手上同时有两个可用码）。 */
  skippedExisting: number;
}

export interface ClaimBatchSummary {
  batchId: string;
  classScope: string | null;
  audience: ClaimAudience;
  codeCount: number;
  createdAt: Date;
  expiresAt: Date;
  exportedAt: Date | null;
  revokedAt: Date | null;
  issued: number;
  used: number;
  revoked: number;
  expired: number;
}

interface CandidateRow {
  person_id: string;
  phone_masked: string | null;
  class_labels: string[] | null;
  student_names: string[] | null;
  relations: string[] | null;
  has_active_code: boolean;
}

const MAX_EXPIRES_DAYS = 365;
const HASH_CONCURRENCY = 8;

/**
 * `guardian_relation.relation_code` 是自由文本（导入层可能给英文代码），
 * 但清单是给班主任和家长看的，已知代码转中文，未知原样保留不丢信息。
 */
const RELATION_LABELS: Record<string, string> = {
  father: "爸爸",
  mother: "妈妈",
  grandfather: "爷爷",
  grandmother: "奶奶",
  maternal_grandfather: "外公",
  maternal_grandmother: "外婆",
  guardian: "监护人",
  other: "其他",
};

function relationLabel(code: string): string {
  return RELATION_LABELS[code] ?? code;
}

/**
 * 认领码批次：按班级生成、一次性导出、整批作废。
 *
 * 设计约束（docs/登录与账号设计.md §5.4–5.5）：
 * - 库里只存 argon2id 哈希，明文只在生成响应里出现一次；
 * - 同一 person 在同一批次只有一个有效码；
 * - 已持有未过期码的人不再重复发放，避免一个人手上两个可用码；
 * - 清单丢失不做二次导出，只能整批作废后重发。
 */
export class ClaimBatchService {
  private readonly db: GuardedDatabase;
  private readonly config: AppConfig;

  constructor(deps: { db: GuardedDatabase; config: AppConfig }) {
    this.db = deps.db;
    this.config = deps.config;
  }

  async generate(input: {
    classScope: string;
    expiresInDays?: number;
    actorPersonId: string;
    /** 发放对象：家长（默认）或学生本人。 */
    audience?: ClaimAudience;
    meta: RequestMeta;
  }): Promise<ClaimBatchResult> {
    const classScope = input.classScope?.trim();
    if (!classScope) throw new AppError("BAD_REQUEST", 400, "classScope is required");

    const audience: ClaimAudience = input.audience ?? "guardian";
    if (audience !== "guardian" && audience !== "student") {
      throw new AppError("BAD_REQUEST", 400, "audience must be guardian or student");
    }

    const expiresInDays = input.expiresInDays ?? this.config.claimTtlDays;
    if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > MAX_EXPIRES_DAYS) {
      throw new AppError(
        "BAD_REQUEST",
        400,
        `expiresInDays must be an integer within 1..${MAX_EXPIRES_DAYS}`,
      );
    }

    try {
      return await withTenant(this.config.tenantId, () =>
        this.db.transaction(async (tx) => {
          const allRows =
            audience === "student"
              ? await this.findStudentCandidates(tx, classScope)
              : await this.findGuardianCandidates(tx, classScope);
          const candidates = allRows.filter((row) => !row.has_active_code);
          const skippedExisting = allRows.length - candidates.length;
          if (candidates.length === 0) {
            throw new AppError(
              "NO_RECIPIENTS",
              400,
              allRows.length > 0
                ? "该班级的家长都已持有未过期的认领码"
                : audience === "student"
                  ? "该班级没有已绑定本人手机号的学生"
                  : "该班级没有可发放认领码的家长",
            );
          }

          const batchId = newId();
          const expiresAt = new Date(Date.now() + expiresInDays * 86_400_000);

          const hashed = await mapWithConcurrency(candidates, HASH_CONCURRENCY, async (row) => {
            // generateClaimCode() 返回展示格式（XXXX-XXXX），入库与校验都用去横线后的归一值，
            // 否则 claim() 的 verifyClaimCode 永远对不上。
            const code = generateClaimCode();
            return { row, code, hash: await hashClaimCode(normalizeClaimCode(code)) };
          });

          await tx.query(
            `insert into claim_batch
               (batch_id, tenant_id, class_scope, audience, code_count, created_by, exported_at, expires_at)
             values ($1, $2, $3, $4, $5, $6, now(), $7)`,
            [
              batchId,
              this.config.tenantId,
              classScope,
              audience,
              hashed.length,
              input.actorPersonId,
              expiresAt,
            ],
          );

          for (const item of hashed) {
            await tx.query(
              `insert into claim_code
                 (claim_id, tenant_id, person_id, code_hash, batch_id, status, expires_at)
               values ($1, $2, $3, $4, $5, 'issued', $6)`,
              [newId(), this.config.tenantId, item.row.person_id, item.hash, batchId, expiresAt],
            );
          }

          await writeAudit(tx, this.config.tenantId, {
            actorPersonId: input.actorPersonId,
            action: "claim_code.batch_created",
            resourceType: "claim_batch",
            resourceId: batchId,
            result: "allow",
            sourceIp: input.meta.sourceIp,
            userAgent: input.meta.userAgent,
            detail: {
              classScope,
              audience,
              codeCount: hashed.length,
              skippedExisting,
              expiresInDays,
              // 只记数量，不记任何明文码
            },
          });

          return {
            batchId,
            classScope,
            audience,
            expiresAt,
            skippedExisting,
            recipients: hashed.map((item) => ({
              personId: item.row.person_id,
              classLabels: item.row.class_labels ?? [],
              studentNames: item.row.student_names ?? [],
              // 学生批次没有"家长关系"，直接标"本人"
              relations:
                audience === "student"
                  ? ["本人"]
                  : (item.row.relations ?? []).map(relationLabel),
              phoneMasked: item.row.phone_masked ?? "",
              claimCode: formatClaimCode(item.code),
            })),
          };
        }),
      );
    } catch (error) {
      translateDbError(error);
    }
  }

  async revoke(input: {
    batchId: string;
    actorPersonId: string;
    meta: RequestMeta;
  }): Promise<{ batchId: string; revoked: number }> {
    return withTenant(this.config.tenantId, () =>
      this.db.transaction(async (tx) => {
        const batch = await tx.query<{ batch_id: string; revoked_at: Date | null }>(
          `select batch_id, revoked_at from claim_batch
            where batch_id = $1 and tenant_id = $2`,
          [input.batchId, this.config.tenantId],
        );
        const row = batch[0];
        if (!row) throw new AppError("BATCH_NOT_FOUND", 404, "批次不存在");
        if (row.revoked_at) {
          throw new AppError("BATCH_ALREADY_REVOKED", 409, "该批次已作废");
        }

        const revoked = await tx.query<{ claim_id: string }>(
          `update claim_code
              set status = 'revoked'
            where tenant_id = $1 and batch_id = $2 and status = 'issued'
            returning claim_id`,
          [this.config.tenantId, input.batchId],
        );

        await tx.query(
          `update claim_batch set revoked_at = now()
            where batch_id = $1 and tenant_id = $2`,
          [input.batchId, this.config.tenantId],
        );

        await writeAudit(tx, this.config.tenantId, {
          actorPersonId: input.actorPersonId,
          action: "claim_code.batch_revoked",
          resourceType: "claim_batch",
          resourceId: input.batchId,
          result: "allow",
          sourceIp: input.meta.sourceIp,
          userAgent: input.meta.userAgent,
          detail: { revoked: revoked.length },
        });

        return { batchId: input.batchId, revoked: revoked.length };
      }),
    );
  }

  async describe(batchId: string): Promise<ClaimBatchSummary> {
    return withTenant(this.config.tenantId, () =>
      this.db.transaction(async (tx) => {
        const rows = await tx.query<{
          batch_id: string;
          class_scope: string | null;
          audience: ClaimAudience;
          code_count: number;
          created_at: Date;
          expires_at: Date;
          exported_at: Date | null;
          revoked_at: Date | null;
        }>(
          `select batch_id, class_scope, audience, code_count, created_at, expires_at, exported_at, revoked_at
             from claim_batch where batch_id = $1 and tenant_id = $2`,
          [batchId, this.config.tenantId],
        );
        const batch = rows[0];
        if (!batch) throw new AppError("BATCH_NOT_FOUND", 404, "批次不存在");

        const counts = await tx.query<{ status: string; n: string }>(
          `select status, count(*)::text as n from claim_code
            where tenant_id = $1 and batch_id = $2
            group by status`,
          [this.config.tenantId, batchId],
        );
        const byStatus = new Map(counts.map((row) => [row.status, Number(row.n)]));

        return {
          batchId: batch.batch_id,
          classScope: batch.class_scope,
          audience: batch.audience,
          codeCount: batch.code_count,
          createdAt: batch.created_at,
          expiresAt: batch.expires_at,
          exportedAt: batch.exported_at,
          revokedAt: batch.revoked_at,
          issued: byStatus.get("issued") ?? 0,
          used: byStatus.get("used") ?? 0,
          revoked: byStatus.get("revoked") ?? 0,
          expired: byStatus.get("expired") ?? 0,
        };
      }),
    );
  }

  /** 导出清单：字段与顺序见 docs/登录与账号设计.md §5.5。 */
  toCsv(result: ClaimBatchResult): string {
    const header = ["班级", "学生姓名", "家长关系", "家长手机号", "认领码", "有效期至"];
    const expires = result.expiresAt.toISOString().slice(0, 10);
    const lines = [header.map(csvField).join(",")];
    for (const recipient of result.recipients) {
      lines.push(
        [
          recipient.classLabels.join("、"),
          recipient.studentNames.join("、"),
          recipient.relations.join("、"),
          recipient.phoneMasked,
          recipient.claimCode,
          expires,
        ]
          .map(csvField)
          .join(","),
      );
    }
    // BOM：Excel 直接双击打开时中文才不乱码。
    return `\uFEFF${lines.join("\r\n")}\r\n`;
  }

  /**
   * 家长批次的目标人群：该班级下有有效监护关系、本人可登录（有手机号）的家长。
   *
   * `has_active_code` 标记「已经持有未过期 issued 码」的人，由调用方排除：
   * 不在这里过滤，是为了把「跳过几人」如实报给管理员，而不是静默少发。
   */
  private async findGuardianCandidates(tx: Queryable, classScope: string): Promise<CandidateRow[]> {
    return tx.query<CandidateRow>(
      `select p.person_id,
              p.phone_masked,
              array_agg(distinct cm.class_label) as class_labels,
              array_agg(distinct s.display_name) as student_names,
              array_agg(distinct gr.relation_code) filter (where gr.relation_code is not null) as relations,
              bool_or(exists (
                select 1 from claim_code cc
                 where cc.tenant_id = $1
                   and cc.person_id = p.person_id
                   and cc.status = 'issued'
                   and cc.expires_at > now())) as has_active_code
         from guardian_relation gr
         join persona pa on pa.persona_id = gr.guardian_persona_id
         join person p on p.person_id = pa.person_id
         join student s on s.student_id = gr.student_id
         join class_membership cm on cm.student_id = s.student_id
        where gr.tenant_id = $1
          and pa.tenant_id = $1
          and p.tenant_id = $1
          and s.tenant_id = $1
          and cm.tenant_id = $1
          and gr.status = 'active'
          and (gr.valid_to is null or gr.valid_to > now())
          and s.status = 'enrolled'
          and cm.class_label = $2
          and cm.valid_from <= current_date
          and (cm.valid_to is null or cm.valid_to > current_date)
          and p.status = 'active'
          and p.phone_hash is not null
        group by p.person_id, p.phone_masked
        order by min(cm.class_label), min(s.display_name)`,
      [this.config.tenantId, classScope],
    );
  }

  /**
   * 学生批次的目标人群：该班级在校、且**本人有手机号**的学生。
   *
   * 没有本人手机号的学生不在候选里——他们走 P2 的「家长号 + 后缀」派生登录名，
   * 由家长批次的清单承载，不能在这里重复发码（一人一码）。
   */
  private async findStudentCandidates(tx: Queryable, classScope: string): Promise<CandidateRow[]> {
    return tx.query<CandidateRow>(
      `select p.person_id,
              p.phone_masked,
              array_agg(distinct cm.class_label) as class_labels,
              array_agg(distinct s.display_name) as student_names,
              array[]::text[] as relations,
              bool_or(exists (
                select 1 from claim_code cc
                 where cc.tenant_id = $1
                   and cc.person_id = p.person_id
                   and cc.status = 'issued'
                   and cc.expires_at > now())) as has_active_code
         from student s
         join persona pa on pa.persona_id = s.persona_id
         join person p on p.person_id = pa.person_id
         join class_membership cm on cm.student_id = s.student_id
        where s.tenant_id = $1
          and pa.tenant_id = $1
          and p.tenant_id = $1
          and cm.tenant_id = $1
          and s.status = 'enrolled'
          and pa.status = 'active'
          and cm.class_label = $2
          and cm.valid_from <= current_date
          and (cm.valid_to is null or cm.valid_to > current_date)
          and p.status = 'active'
          and p.phone_hash is not null
        group by p.person_id, p.phone_masked
        order by min(cm.class_label), min(s.display_name)`,
      [this.config.tenantId, classScope],
    );
  }
}

/** 限制并发：argon2 是刻意慢的，串行 40 个码就要 2 秒以上。 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await work(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function csvField(value: string): string {
  if (!/[",\r\n]/.test(value)) return value;
  return `"${value.replaceAll('"', '""')}"`;
}
