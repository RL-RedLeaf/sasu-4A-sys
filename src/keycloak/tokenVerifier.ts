import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTVerifyGetKey,
  type JWTPayload,
} from "jose";
import type { PersonaType } from "../domain/persona.ts";
import { PERSONA_TYPES } from "../domain/persona.ts";
import { AppError, unauthenticated } from "../domain/errors.ts";
import { uuidVersion } from "../domain/uuidv7.ts";

/**
 * Keycloak 签发的 access token 里 broker 真正需要的 claims。
 *
 * `sub` 必须是 person_id（UUIDv7），不是 Keycloak 内部用户 UUID；
 * `active_persona` / `current_student_id` 必须来自当前 Keycloak 会话，
 * 不能由前端传参或应用自行拼接。
 */
export interface KeycloakClaims {
  sub: string;
  tenant_id: string;
  persona_id: string;
  active_persona: PersonaType;
  current_student_id: string | null;
  sid: string;
  auth_epoch: number;
  jti: string | null;
  exp: number;
  iat: number | null;
}

export interface KeycloakTokenVerifierOptions {
  issuer: string;
  audience: string;
  jwks: JWTVerifyGetKey;
  maxAccessTokenTtlSeconds?: number;
  clockToleranceSeconds?: number;
  now?: () => number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requiredString(payload: JWTPayload, key: string): string {
  const value = payload[key];
  if (typeof value !== "string" || value.length === 0) {
    throw unauthenticated("INVALID_TOKEN");
  }
  return value;
}

function optionalString(payload: JWTPayload, key: string): string | null {
  const value = payload[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0) {
    throw unauthenticated("INVALID_TOKEN");
  }
  return value;
}

/**
 * 只做协议层校验：RS256 验签、iss/aud/exp、必填 claims、persona 约束。
 *
 * 不查本地 session 表，也不在 broker 里维护“会话是否有效”的第二套答案。
 * Keycloak 是唯一会话权威；L5 的已签发 token 残留上限就是 access TTL。
 */
export class KeycloakTokenVerifier {
  private readonly issuer: string;
  private readonly audience: string;
  private readonly jwks: JWTVerifyGetKey;
  private readonly maxAccessTokenTtlSeconds: number;
  private readonly clockToleranceSeconds: number;
  private readonly now: () => number;

  constructor(options: KeycloakTokenVerifierOptions) {
    this.issuer = options.issuer;
    this.audience = options.audience;
    this.jwks = options.jwks;
    this.maxAccessTokenTtlSeconds = options.maxAccessTokenTtlSeconds ?? 300;
    this.clockToleranceSeconds = options.clockToleranceSeconds ?? 5;
    this.now = options.now ?? Date.now;
  }

  static withRemoteJwks(options: {
    issuer: string;
    audience: string;
    jwksUrl: string;
    maxAccessTokenTtlSeconds?: number;
    clockToleranceSeconds?: number;
    now?: () => number;
  }): KeycloakTokenVerifier {
    return new KeycloakTokenVerifier({
      issuer: options.issuer,
      audience: options.audience,
      jwks: createRemoteJWKSet(new URL(options.jwksUrl)),
      maxAccessTokenTtlSeconds: options.maxAccessTokenTtlSeconds,
      clockToleranceSeconds: options.clockToleranceSeconds,
      now: options.now,
    });
  }

  async verify(raw: string): Promise<KeycloakClaims> {
    try {
      const { payload } = await jwtVerify(raw, this.jwks, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: ["RS256"],
        clockTolerance: this.clockToleranceSeconds,
        currentDate: new Date(this.now()),
        requiredClaims: ["sub", "exp", "iat", "sid"],
      });

      const sub = requiredString(payload, "sub");
      if (uuidVersion(sub) !== 7) throw unauthenticated("INVALID_SUBJECT");
      if (typeof payload.exp !== "number") throw unauthenticated("INVALID_TOKEN");

      const tenantId = requiredString(payload, "tenant_id");
      if (!UUID.test(tenantId)) throw unauthenticated("INVALID_TOKEN");

      const personaId = requiredString(payload, "persona_id");
      if (!UUID.test(personaId)) throw unauthenticated("INVALID_TOKEN");

      const activePersona = requiredString(payload, "active_persona");
      if (!(PERSONA_TYPES as readonly string[]).includes(activePersona)) {
        throw unauthenticated("INVALID_PERSONA");
      }

      const currentStudentId = optionalString(payload, "current_student_id");
      if (activePersona === "guardian" && !currentStudentId) {
        throw unauthenticated("GUARDIAN_CHILD_CONTEXT_REQUIRED");
      }
      if (activePersona !== "guardian" && currentStudentId) {
        throw unauthenticated("INVALID_TOKEN");
      }
      if (currentStudentId && !UUID.test(currentStudentId)) {
        throw unauthenticated("INVALID_TOKEN");
      }

      const authEpoch = payload.auth_epoch;
      if (typeof authEpoch !== "number" || !Number.isSafeInteger(authEpoch) || authEpoch < 0) {
        throw unauthenticated("INVALID_TOKEN");
      }

      const sid = requiredString(payload, "sid");
      if (!UUID.test(sid)) throw unauthenticated("INVALID_TOKEN");

      if (
        typeof payload.iat === "number" &&
        payload.exp - payload.iat > this.maxAccessTokenTtlSeconds
      ) {
        throw unauthenticated("TOKEN_TTL_TOO_LONG");
      }

      return {
        sub,
        tenant_id: tenantId,
        persona_id: personaId,
        active_persona: activePersona as PersonaType,
        current_student_id: currentStudentId,
        sid,
        auth_epoch: authEpoch,
        jti: optionalString(payload, "jti"),
        exp: payload.exp,
        iat: typeof payload.iat === "number" ? payload.iat : null,
      };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw unauthenticated("INVALID_TOKEN");
    }
  }
}
