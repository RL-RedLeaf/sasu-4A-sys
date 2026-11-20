export interface ConnectorIdentity {
  personId: string;
}

export interface AuthStateStore {
  create(input: { state: string; expiresAtMs: number }): Promise<void>;
  consume(input: { state: string }): Promise<boolean>;
  markAuthCodeUsed(input: { authCode: string }): Promise<boolean>;
}

export interface IdentityResolver {
  resolve(input: {
    sourceSystem: "dingtalk";
    idType: "user_id" | "union_id";
    externalScope: string;
    externalId: string;
    meta: { sourceIp: string | null; userAgent: string | null };
  }): Promise<ConnectorIdentity | null>;
}

export interface DingtalkClientConfig {
  clientId: string;
  clientSecret: string;
  apiBaseUrl: string;
}
