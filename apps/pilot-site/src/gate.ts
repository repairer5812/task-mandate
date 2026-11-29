import { bindOwner, ONLINE_CONSTRAINT, type OnlineBound, type OnlineCode, type OnlineVerifierConfig, openOnlineMandate } from "@task-mandate/core";
import { verifyPersonAttestation } from "@task-mandate/core/internal";

export interface OpenedPilot {
  bound: OnlineBound;
  jti: string;
  nbf: number;
  exp: number;
  tokenHash: string;
  mandate: string;
}

/** Open a pilot mandate and bind the attested owner. No network lookup. */
export async function openConsented(token: string, config: OnlineVerifierConfig, now: Date): Promise<{ ok: true; opened: OpenedPilot } | { ok: false; code: OnlineCode }> {
  const mandate = await openOnlineMandate(token, config.supportedConstraints ?? [ONLINE_CONSTRAINT.state, ONLINE_CONSTRAINT.schema, ONLINE_CONSTRAINT.budget]);
  if (!mandate.ok) return mandate;
  const parsed = mandate.mandate;
  if (!config.authorityIds.includes(parsed.authorityId)) return { ok: false, code: "TASK_NOT_ALLOWED" };
  const trusted = config.trustedIssuers ?? [];
  if (trusted.length > 0 && !trusted.includes(parsed.iss)) return { ok: false, code: "ISSUER_NOT_TRUSTED" };
  const nowSec = Math.floor(now.getTime() / 1000);
  const skew = config.clockSkewSec ?? 30;
  const person = await verifyPersonAttestation(parsed.pa, { origin: config.origin, nowSec, clockSkewSec: skew, issuers: config.personIssuers, mandateIss: parsed.iss, mandateSub: parsed.sub, mandateExp: parsed.exp });
  if (!person.ok) return { ok: false, code: "PERSON_INVALID" };
  if (parsed.aud !== config.origin) return { ok: false, code: "AUD_MISMATCH" };
  // Allow pre-registering the next chunk before `nbf`, while rejecting already-expired or oversized mandates.
  if (nowSec >= parsed.exp + skew || nowSec >= parsed.tend + skew) return { ok: false, code: "EXPIRED" };
  const maxLife = config.maxLifetimeSec ?? 86_400;
  const maxTask = config.maxTaskSec ?? 2_592_000;
  if (parsed.exp - parsed.nbf > maxLife || parsed.tend - parsed.tbeg > maxTask) return { ok: false, code: "LIFETIME_TOO_LONG" };
  return { ok: true, opened: { bound: bindOwner(parsed, person.person.iss, person.person.sub), jti: parsed.jti, nbf: parsed.nbf, exp: parsed.exp, tokenHash: parsed.tokenHash, mandate: token.trim() } };
}
