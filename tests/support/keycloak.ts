import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTVerifyGetKey,
} from "jose";
import type { PersonaType } from "../../src/domain/persona.ts";

export interface TestKeycloak {
  jwks: JWTVerifyGetKey;
  sign(input: {
    sub: string;
    tenantId: string;
    personaId: string;
    activePersona: PersonaType;
    currentStudentId: string | null;
    sid: string;
    authEpoch: number;
    jti?: string;
    expiresInSeconds?: number;
    now?: number;
  }): Promise<string>;
}

/** 用本地 RSA 密钥模拟 Keycloak 的 JWKS，不依赖外网或 Docker。 */
export async function createTestKeycloak(options: {
  issuer: string;
  audience: string;
}): Promise<TestKeycloak> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const jwks = createLocalJWKSet({
    keys: [{ ...publicJwk, alg: "RS256", use: "sig", kid: "test-key" }],
  });

  return {
    jwks,
    async sign(input) {
      const issuedAt = Math.floor((input.now ?? Date.now()) / 1000);
      const expiresInSeconds = input.expiresInSeconds ?? 300;
      return new SignJWT({
        tenant_id: input.tenantId,
        persona_id: input.personaId,
        active_persona: input.activePersona,
        current_student_id: input.currentStudentId,
        sid: input.sid,
        auth_epoch: input.authEpoch,
      })
        .setProtectedHeader({ alg: "RS256", kid: "test-key", typ: "JWT" })
        .setSubject(input.sub)
        .setIssuer(options.issuer)
        .setAudience(options.audience)
        .setJti(input.jti ?? crypto.randomUUID())
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + expiresInSeconds)
        .sign(privateKey);
    },
  };
}
