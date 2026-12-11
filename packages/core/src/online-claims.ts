import { decodeJwt, splitSdJwt } from "@sd-jwt/core";
import { normalizePublicJwk, thumbprint } from "./jwk.js";
import { LIMIT, utf8Size } from "./limits.js";
import { issuerSignatureMatches } from "./mandate.js";
import { onlineTokenHash } from "./online-canon.js";
import type { OpenedOnline } from "./online-claims-types.js";
import { CLAIM, ISSUER_PREFIX, JOSE, ONLINE_BODY, ONLINE_CLAIM, ONLINE_CONSTRAINT, ONLINE_JWK, ONLINE_PROFILE, ONLINE_TASK } from "./profile.js";
import { hasDisclosureMarkers, isRecord } from "./util.js";

export type { OpenedOnline } from "./online-claims-types.js";

const KNOWN_CONSTRAINTS = new Set<string>(Object.values(ONLINE_CONSTRAINT));
const PRIVATE_JWK = ["d", "p", "q", "dp", "dq", "qi", "k"] as const;

type ClaimCode = "MANDATE_MALFORMED" | "MANDATE_SIG_INVALID" | "PROFILE_UNSUPPORTED" | "CONSTRAINT_UNSUPPORTED";
type ClaimResult = { ok: true; mandate: OpenedOnline } | { ok: false; code: ClaimCode };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

const MAX_BOUND = 1_000_000;

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/** Seat counts and action budgets. Timestamps stay on `integer`. */
function boundedCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_BOUND) return undefined;
  return value;
}

function publicJwk(value: unknown): JsonWebKey | undefined {
  if (!isRecord(value)) return undefined;
  for (const field of PRIVATE_JWK) if (value[field] !== undefined) return undefined;
  if (value.kty !== ONLINE_JWK.kty || value.crv !== ONLINE_JWK.crv || text(value.x) === undefined) return undefined;
  try {
    return normalizePublicJwk(value as JsonWebKey);
  } catch {
    return undefined;
  }
}

function reserveParams(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes(ONLINE_BODY.slot) || !keys.includes(ONLINE_BODY.seats)) return undefined;
  const slot = text(value[ONLINE_BODY.slot]);
  const seats = boundedCount(value[ONLINE_BODY.seats]);
  if (!slot || seats === undefined) return undefined;
  return { slot, seats };
}

function readConstraints(value: unknown, supported: readonly string[]): string[] | "malformed" | "unsupported" {
  if (value === undefined) return "unsupported";
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item === "")) return "malformed";
  const items = value as string[];
  if (items.some((item) => !KNOWN_CONSTRAINTS.has(item))) return "unsupported";
  if (supported.some((item) => !items.includes(item))) return "unsupported";
  return [...new Set(items)];
}

/** Read a pilot mandate. Does not check time, audience, person, or HTTP. */
export async function openOnlineMandate(token: string, supportedConstraints: readonly string[]): Promise<ClaimResult> {
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  let jwt: string;
  try {
    const parts = splitSdJwt(token.trim());
    // Same rule as v0: claims live only in the issuer JWT. A disclosure the verifier ignored could hide a constraint.
    if (parts.disclosures.length > 0 || parts.kbJwt) return { ok: false, code: "MANDATE_MALFORMED" };
    const decoded = decodeJwt<Record<string, unknown>, Record<string, unknown>>(parts.jwt);
    if (!isRecord(decoded.header) || !isRecord(decoded.payload)) return { ok: false, code: "MANDATE_MALFORMED" };
    header = decoded.header;
    payload = decoded.payload;
    jwt = parts.jwt;
  } catch {
    return { ok: false, code: "MANDATE_MALFORMED" };
  }
  if (header[JOSE.typ] !== JOSE.typValue) return { ok: false, code: "MANDATE_MALFORMED" };
  if (hasDisclosureMarkers(payload)) return { ok: false, code: "MANDATE_MALFORMED" };
  if (payload[CLAIM.vct] !== ONLINE_PROFILE.vct) return { ok: false, code: "PROFILE_UNSUPPORTED" };

  const iss = text(payload[CLAIM.iss]);
  const sub = text(payload[CLAIM.sub]);
  const aud = text(payload[CLAIM.aud]);
  const jti = text(payload[CLAIM.jti]);
  const tid = text(payload[CLAIM.tid]);
  const authorityId = text(payload[ONLINE_CLAIM.authorityId]);
  const pa = text(payload[CLAIM.pa]);
  const iat = integer(payload[CLAIM.iat]);
  const nbf = integer(payload[CLAIM.nbf]);
  const exp = integer(payload[CLAIM.exp]);
  const tbeg = integer(payload[CLAIM.tbeg]);
  const tend = integer(payload[CLAIM.tend]);
  const task = payload[CLAIM.task];
  const limits = payload[CLAIM.limits];
  if (!iss || !sub || !aud || !jti || !tid || !authorityId || !pa) return { ok: false, code: "MANDATE_MALFORMED" };
  if (iat === undefined || nbf === undefined || exp === undefined || tbeg === undefined || tend === undefined) return { ok: false, code: "MANDATE_MALFORMED" };
  if (!isRecord(task) || !isRecord(limits)) return { ok: false, code: "MANDATE_MALFORMED" };
  const taskType = text(task[CLAIM.type]);
  const resource = text(task[CLAIM.resource]);
  const maxActions = boundedCount(limits[CLAIM.maxActions]);
  if (!taskType || !resource || maxActions === undefined) return { ok: false, code: "MANDATE_MALFORMED" };
  if (iss.length > LIMIT.nameChars || sub.length > LIMIT.nameChars || jti.length > LIMIT.idChars || tid.length > LIMIT.idChars) return { ok: false, code: "MANDATE_MALFORMED" };
  if (utf8Size(pa) > LIMIT.attestationBytes || utf8Size(token) > LIMIT.headerBytes) return { ok: false, code: "MANDATE_MALFORMED" };
  if (nbf > exp || iat > exp || tend < exp || tbeg > nbf) return { ok: false, code: "MANDATE_MALFORMED" };
  const rawParams = task[CLAIM.params];
  const params = taskType === ONLINE_TASK.reserve ? reserveParams(rawParams) : isRecord(rawParams) ? rawParams : undefined;
  if (!params) return { ok: false, code: "MANDATE_MALFORMED" };
  const constraints = readConstraints(payload[ONLINE_CLAIM.requiredConstraints], supportedConstraints);
  if (constraints === "malformed") return { ok: false, code: "MANDATE_MALFORMED" };
  if (constraints === "unsupported") return { ok: false, code: "CONSTRAINT_UNSUPPORTED" };
  const confirmation = payload[CLAIM.cnf];
  const agentPublic = publicJwk(isRecord(confirmation) ? confirmation[CLAIM.jwk] : undefined);
  if (!agentPublic || !publicJwk(header[JOSE.jwk])) return { ok: false, code: "MANDATE_MALFORMED" };
  let agentKeyId = "";
  let principalThumb = "";
  try {
    agentKeyId = await thumbprint(agentPublic);
    principalThumb = iss.startsWith(ISSUER_PREFIX) ? iss.slice(ISSUER_PREFIX.length) : "";
    if (!principalThumb) return { ok: false, code: "MANDATE_MALFORMED" };
  } catch {
    return { ok: false, code: "MANDATE_MALFORMED" };
  }
  if (!(await issuerSignatureMatches(header, iss, jwt))) return { ok: false, code: "MANDATE_SIG_INVALID" };
  const mandate: OpenedOnline = { tokenHash: await onlineTokenHash(token), jti, nbf, exp, iat, pa, agentPublic, authorityId, aud, iss, sub, tid, agentKeyId, principalThumb, taskType, resource, params, maxActions, tbeg, tend, constraints };
  return { ok: true, mandate };
}
