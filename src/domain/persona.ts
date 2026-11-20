export const PERSONA_TYPES = ["staff", "guardian", "student", "alumnus", "external"] as const;
export type PersonaType = (typeof PERSONA_TYPES)[number];

export interface PersonaRef {
  personaId: string;
  type: PersonaType;
  displayLabel: string;
}

export function isPersonaType(value: string): value is PersonaType {
  return (PERSONA_TYPES as readonly string[]).includes(value);
}
