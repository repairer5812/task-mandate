/** Pilot mandate after signature and shape checks. The owner comes from `pa`. */
export interface OpenedOnline {
  tokenHash: string;
  jti: string;
  nbf: number;
  exp: number;
  iat: number;
  pa: string;
  agentPublic: JsonWebKey;
  authorityId: string;
  aud: string;
  iss: string;
  sub: string;
  tid: string;
  agentKeyId: string;
  principalThumb: string;
  taskType: string;
  resource: string;
  params: Record<string, unknown>;
  maxActions: number;
  tbeg: number;
  tend: number;
  constraints: readonly string[];
}
