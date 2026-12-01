import { AppError } from "../domain/errors.ts";

/** Postgres 唯一键冲突统一翻译，禁止把库内约束名暴露给前端。 */
export function translateDbError(error: unknown): never {
  const code = (error as { code?: string } | null)?.code;
  const constraint = (error as { constraint?: string } | null)?.constraint ?? "";

  if (code === "23505" || code === "23505".toUpperCase()) {
    if (constraint.includes("claim_code_hash_uq")) {
      throw new AppError("CLAIM_CODE_CONFLICT", 409, "认领码冲突，请重新生成");
    }
    if (constraint.includes("person_phone_hash_uq")) {
      throw new AppError("PHONE_IN_USE", 409, "该手机号已被使用");
    }
    if (constraint.includes("external_identity_four_tuple_uq")) {
      throw new AppError("EXTERNAL_IDENTITY_IN_USE", 409, "该外部身份已绑定其他账号");
    }
    if (constraint.includes("phone_change_pending_uq")) {
      throw new AppError("PHONE_CHANGE_PENDING", 409, "已有待审批的换号申请");
    }
    if (constraint.includes("claim_code_batch_person_uq")) {
      throw new AppError("CLAIM_CODE_CONFLICT", 409, "该账号在本批次已有认领码");
    }
    throw new AppError("DUPLICATE", 409, "数据重复");
  }
  if (code === "23514" || code === "23503") {
    throw new AppError("CONSTRAINT_VIOLATION", 400, "数据不满足约束");
  }
  throw error;
}
