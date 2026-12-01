import type { OnlineBound } from "./online-types.js";

/** Pilot mandate after signature and shape checks. The owner comes from `pa`. */
export interface OpenedOnline extends Omit<OnlineBound, "ownerIss" | "ownerSub"> {
  tokenHash: string;
  jti: string;
  nbf: number;
  exp: number;
  iat: number;
  pa: string;
  agentPublic: JsonWebKey;
}
