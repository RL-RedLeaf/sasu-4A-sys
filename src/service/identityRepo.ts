import type { Queryable } from "../store/db.ts";
import type { PersonaRef, PersonaType } from "../domain/persona.ts";
import { forbidden } from "../domain/errors.ts";

export interface PersonRow {
  person_id: string;
  phone_hash: string | null;
  phone_masked: string | null;
  status: "active" | "disabled" | "merged";
  auth_epoch: number;
}

export async function findPersonByPhoneHash(
  tx: Queryable,
  tenantId: string,
  phoneHash: string,
): Promise<PersonRow | null> {
  // 唯一允许的"由手机号定位人"的路径，仅发生在登录入口；运行期不做匹配/合并。
  const rows = await tx.query<PersonRow>(
    `select person_id, phone_hash, phone_masked, status, auth_epoch
       from person
      where tenant_id = $1 and phone_hash = $2`,
    [tenantId, phoneHash],
  );
  return rows[0] ?? null;
}

export async function listPersonas(
  tx: Queryable,
  tenantId: string,
  personId: string,
): Promise<PersonaRef[]> {
  const rows = await tx.query<{ persona_id: string; type: PersonaType; display_label: string | null }>(
    `select pa.persona_id,
            pa.type,
            coalesce(st.display_name, initcap(pa.type)) as display_label
       from persona pa
  left join student st on st.persona_id = pa.persona_id
      where pa.tenant_id = $1
        and pa.person_id = $2
        and pa.status = 'active'
        and pa.valid_from <= now()
        and (pa.valid_to is null or pa.valid_to > now())
      order by array_position(array['staff','guardian','student','alumnus','external']::text[], pa.type)`,
    [tenantId, personId],
  );
  return rows.map((row) => ({
    personaId: row.persona_id,
    type: row.type,
    displayLabel: row.display_label ?? row.type,
  }));
}

export async function getPersona(
  tx: Queryable,
  tenantId: string,
  personId: string,
  personaId: string,
): Promise<PersonaRef | null> {
  const personas = await listPersonas(tx, tenantId, personId);
  return personas.find((persona) => persona.personaId === personaId) ?? null;
}

export interface ChildSummary {
  studentId: string;
  displayName: string;
  classLabel: string | null;
  current: boolean;
}

/** 只返回与当前 guardian persona 有有效关系的孩子；越权问题从查询源头杜绝。 */
export async function listChildren(
  tx: Queryable,
  tenantId: string,
  guardianPersonaId: string,
  currentStudentId: string | null,
): Promise<ChildSummary[]> {
  const rows = await tx.query<{
    student_id: string;
    display_name: string;
    class_label: string | null;
  }>(
    `select s.student_id,
            s.display_name,
            (
              select cm.class_label
                from class_membership cm
               where cm.tenant_id = s.tenant_id
                 and cm.student_id = s.student_id
                 and cm.valid_from <= current_date
                 and (cm.valid_to is null or cm.valid_to > current_date)
               order by cm.valid_from desc
               limit 1
            ) as class_label
       from guardian_relation gr
       join student s on s.student_id = gr.student_id
      where gr.tenant_id = $1
        and gr.guardian_persona_id = $2
        and gr.status = 'active'
        and (gr.valid_to is null or gr.valid_to > now())
        and s.status = 'enrolled'
      order by class_label nulls last, s.display_name`,
    [tenantId, guardianPersonaId],
  );
  return rows.map((row) => ({
    studentId: row.student_id,
    displayName: row.display_name,
    classLabel: row.class_label,
    current: row.student_id === currentStudentId,
  }));
}

export async function assertGuardianOf(
  tx: Queryable,
  tenantId: string,
  guardianPersonaId: string,
  studentId: string,
): Promise<void> {
  const rows = await tx.query(
    `select 1
       from guardian_relation gr
       join student s on s.student_id = gr.student_id
      where gr.tenant_id = $1
        and gr.guardian_persona_id = $2
        and gr.student_id = $3
        and gr.status = 'active'
        and (gr.valid_to is null or gr.valid_to > now())
        and s.status = 'enrolled'`,
    [tenantId, guardianPersonaId, studentId],
  );
  if (rows.length === 0) {
    throw forbidden("FORBIDDEN_RESOURCE");
  }
}
