import type { PGlite } from "@electric-sql/pglite";
import { uuidv7 } from "../../src/domain/uuidv7.ts";
import { hashPhone } from "../../src/domain/phone.ts";
import { formatClaimCode, hashClaimCode } from "../../src/domain/claimCode.ts";
import { hashPassword } from "../../src/domain/password.ts";

export const TENANT_A = "01930000-0000-7000-8000-00000000000a";
export const TENANT_B = "01930000-0000-7000-8000-00000000000b";
export const PEPPER = "test-pepper-0123456789abcdef";

export const PHONES = {
  teacherParent: "13800000001",
  parentTwoKids: "13800000002",
  parentOneKid: "13800000003",
  stranger: "13800000004",
  otherTenant: "13800000005",
  /** 学生本人手机号：模拟"高中档"——有自己号的学生（child1）。 */
  studentSelf: "13700000001",
};

export const CLAIM_CODES = {
  teacherParent: "K7MQ-3XP9",
  parentTwoKids: "ABCD-2345",
  parentOneKid: "WXYZ-6789",
  otherTenant: "QQQQ-2222",
};

export interface SeedResult {
  ids: {
    teacherPerson: string;
    teacherStaffPersona: string;
    teacherGuardianPersona: string;
    parentPerson: string;
    parentGuardianPersona: string;
    oneKidPerson: string;
    oneKidGuardianPersona: string;
    child1: string;
    child2: string;
    child3: string;
    outsiderChild: string;
    /** child1 的学生 person / persona：绑定学生本人手机号，可走独立账号登录。 */
    studentPerson1: string;
    studentPersona1: string;
    otherTenantPerson: string;
  };
}

/**
 * 测试数据全部为虚构值，不含任何真实校名/姓名/手机号。
 * 必须在 owner 连接上执行（set role 之后再造数据会被 RLS 挡住）。
 */
export async function seed(db: PGlite): Promise<SeedResult> {
  const ids = {
    teacherPerson: uuidv7(),
    teacherStaffPersona: uuidv7(),
    teacherGuardianPersona: uuidv7(),
    parentPerson: uuidv7(),
    parentGuardianPersona: uuidv7(),
    oneKidPerson: uuidv7(),
    oneKidGuardianPersona: uuidv7(),
    child1: uuidv7(),
    child2: uuidv7(),
    child3: uuidv7(),
    outsiderChild: uuidv7(),
    // 在下面的学生循环里赋值（child1 有本人手机号）
    studentPerson1: "",
    studentPersona1: "",
    otherTenantPerson: uuidv7(),
  };

  await db.exec(`
    insert into tenant (tenant_id, code, name) values
      ('${TENANT_A}', 'tenant-a', '测试租户 A'),
      ('${TENANT_B}', 'tenant-b', '测试租户 B');
  `);

  const people: Array<[string, string, string | null]> = [
    [ids.teacherPerson, TENANT_A, PHONES.teacherParent],
    [ids.parentPerson, TENANT_A, PHONES.parentTwoKids],
    [ids.oneKidPerson, TENANT_A, PHONES.parentOneKid],
    [ids.otherTenantPerson, TENANT_B, PHONES.otherTenant],
  ];
  for (const [personId, tenantId, phone] of people) {
    await db.query(
      `insert into person (person_id, tenant_id, phone_hash, phone_masked, phone_verified_at)
       values ($1, $2, $3, $4, now())`,
      [personId, tenantId, phone ? hashPhone(phone, PEPPER) : null, phone ? `138****${phone.slice(-4)}` : null],
    );
  }

  const personas: Array<[string, string, string, string]> = [
    [ids.teacherStaffPersona, ids.teacherPerson, TENANT_A, "staff"],
    [ids.teacherGuardianPersona, ids.teacherPerson, TENANT_A, "guardian"],
    [ids.parentGuardianPersona, ids.parentPerson, TENANT_A, "guardian"],
    [ids.oneKidGuardianPersona, ids.oneKidPerson, TENANT_A, "guardian"],
  ];
  for (const [personaId, personId, tenantId, type] of personas) {
    await db.query(
      `insert into persona (persona_id, person_id, tenant_id, type) values ($1, $2, $3, $4)`,
      [personaId, personId, tenantId, type],
    );
  }

  const students: Array<[string, string, string, string]> = [
    [ids.child1, TENANT_A, "示例·甲同学", "三年级2班"],
    [ids.child2, TENANT_A, "示例·乙同学", "五年级1班"],
    [ids.child3, TENANT_A, "示例·丙同学", "五年级1班"],
    [ids.outsiderChild, TENANT_A, "示例·丁同学", "四年级3班"],
  ];
  for (const [studentId, tenantId, name, classLabel] of students) {
    const personaId = uuidv7();
    const studentPerson = uuidv7();
    // child1 绑定本人手机号，模拟"高中档"有号学生；其余学生保持无号（走 P2 派生）。
    const selfPhone = studentId === ids.child1 ? PHONES.studentSelf : null;
    await db.query(
      `insert into person
         (person_id, tenant_id, phone_hash, phone_masked, phone_verified_at, status)
       values ($1, $2, $3, $4, $5, 'active')`,
      [
        studentPerson,
        tenantId,
        selfPhone ? hashPhone(selfPhone, PEPPER) : null,
        selfPhone ? `137****${selfPhone.slice(-4)}` : null,
        selfPhone ? new Date() : null,
      ],
    );
    await db.query(
      `insert into persona (persona_id, person_id, tenant_id, type) values ($1, $2, $3, 'student')`,
      [personaId, studentPerson, tenantId],
    );
    await db.query(
      `insert into student (student_id, tenant_id, persona_id, display_name) values ($1, $2, $3, $4)`,
      [studentId, tenantId, personaId, name],
    );
    await db.query(
      `insert into class_membership
         (membership_id, tenant_id, student_id, class_id, class_label, valid_from)
       values ($1, $2, $3, $4, $5, current_date - 30)`,
      [uuidv7(), tenantId, studentId, classLabel, classLabel],
    );
    if (studentId === ids.child1) {
      ids.studentPerson1 = studentPerson;
      ids.studentPersona1 = personaId;
    }
  }

  const relations: Array<[string, string, string, string]> = [
    [ids.parentGuardianPersona, ids.child1, TENANT_A, "mother"],
    [ids.parentGuardianPersona, ids.child2, TENANT_A, "mother"],
    [ids.parentGuardianPersona, ids.child3, TENANT_A, "mother"],
    [ids.oneKidGuardianPersona, ids.child1, TENANT_A, "father"],
    [ids.teacherGuardianPersona, ids.child3, TENANT_A, "father"],
  ];
  for (const [personaId, studentId, tenantId, relation] of relations) {
    await db.query(
      `insert into guardian_relation
         (relation_id, tenant_id, guardian_persona_id, student_id, relation_code, source_batch_id)
       values ($1, $2, $3, $4, $5, 'seed-batch')`,
      [uuidv7(), tenantId, personaId, studentId, relation],
    );
  }

  const passwordHash = await hashPassword("Passw0rd!");
  for (const personId of [ids.teacherPerson, ids.parentPerson, ids.oneKidPerson]) {
    await db.query(
      `insert into credential (person_id, tenant_id, password_hash) values ($1, $2, $3)`,
      [personId, TENANT_A, passwordHash],
    );
  }

  const claims: Array<[string, string, string, string]> = [
    [ids.teacherPerson, TENANT_A, CLAIM_CODES.teacherParent, "batch-a"],
    [ids.parentPerson, TENANT_A, CLAIM_CODES.parentTwoKids, "batch-a"],
    [ids.oneKidPerson, TENANT_A, CLAIM_CODES.parentOneKid, "batch-a"],
    [ids.otherTenantPerson, TENANT_B, CLAIM_CODES.otherTenant, "batch-b"],
  ];
  for (const [personId, tenantId, code, batch] of claims) {
    await db.query(
      `insert into claim_code
         (claim_id, tenant_id, person_id, code_hash, batch_id, expires_at)
       values ($1, $2, $3, $4, $5, now() + interval '30 days')`,
      [uuidv7(), tenantId, personId, await hashClaimCode(formatClaimCode(code).replace("-", "")), batch],
    );
  }

  return { ids };
}

export async function seedDingtalkExternalIdentities(
  db: PGlite,
  ids: SeedResult["ids"],
  appScope: string,
): Promise<void> {
  const insert = async (
    personId: string,
    idType: "user_id" | "union_id",
    externalScope: string,
    externalId: string,
  ) => {
    await db.query(
      `insert into external_identity
         (external_identity_id, tenant_id, person_id, source_system, id_type,
          external_scope, external_id_norm, source_batch_id)
       values ($1, $2, $3, 'dingtalk', $4, $5, $6, 'seed-batch')`,
      [uuidv7(), TENANT_A, personId, idType, externalScope, externalId],
    );
  };
  await insert(ids.teacherPerson, "user_id", "corp-a", "user-teacher");
  await insert(ids.teacherPerson, "union_id", appScope, "union-teacher");
}
