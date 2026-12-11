import { readChunksWithin } from "./body-read.js";
import { DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_LIFETIME_SEC, DEFAULT_MAX_TASK_SEC } from "./config.js";
import { checkHttpSignature, declaredBodyLength } from "./http-signature.js";
import { LIMIT, utf8Size } from "./limits.js";
import { reservationContentHash } from "./online-canon.js";
import { openOnlineMandate } from "./online-claims.js";
import { assertOnlineConfig, onlineSkew, onlineSwitch, PILOT_CONSTRAINTS } from "./online-config.js";
import { bindOwner, parseReservationBody, reservationAllowed } from "./online-policy.js";
import type { OnlineStoreV1, OnlineVerdict, OnlineVerifierConfig } from "./online-types.js";
import { onlineHttpStatus } from "./online-types.js";
import { verifyPersonAttestation } from "./person.js";
import { PROFILE } from "./profile.js";
import { unixSeconds } from "./util.js";
import { actionCountKey } from "./verify.js";

export interface OnlineVerifyOptions {
  /** Accepted so a test can prove the verifier does not fetch presented URLs. */
  lookup?: (url: string) => Promise<unknown>;
}

function deny(code: Parameters<typeof onlineHttpStatus>[0]): OnlineVerdict {
  return { ok: false, code, httpStatus: onlineHttpStatus(code) };
}

async function readBody(request: Request, maxBodyBytes: number): Promise<Uint8Array | undefined> {
  const stream = request.clone().body;
  if (!stream) return new Uint8Array();
  return readChunksWithin(stream.getReader(), maxBodyBytes);
}

/**
 * Pilot request check, then `OnlineStoreV1.admit`.
 * Seat commit is not done here. A v0 store fails in `assertOnlineConfig`.
 * `options.lookup` is never called.
 */
export async function verifyOnlineRequest(request: Request, config: OnlineVerifierConfig, store: OnlineStoreV1, now: Date = new Date(), options?: OnlineVerifyOptions): Promise<OnlineVerdict> {
  assertOnlineConfig(config, store);
  void options?.lookup;
  const skew = onlineSkew(config);
  const nowSec = unixSeconds(now);
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const token = request.headers.get(PROFILE.header);
  if (token === null) return deny("NO_MANDATE");
  const declared = declaredBodyLength(request);
  if (declared !== undefined && declared > maxBodyBytes) return deny("BODY_TOO_LARGE");
  if (utf8Size(token) > LIMIT.headerBytes) return deny("MANDATE_MALFORMED");

  const supported = config.supportedConstraints ?? PILOT_CONSTRAINTS;
  const opened = await openOnlineMandate(token, supported);
  if (!opened.ok) return deny(opened.code);
  const mandate = opened.mandate;
  if (!config.authorityIds.includes(mandate.authorityId)) return deny("TASK_NOT_ALLOWED");
  const trusted = config.trustedIssuers ?? [];
  if (trusted.length > 0 && !trusted.includes(mandate.iss)) return deny("ISSUER_NOT_TRUSTED");

  const person = await verifyPersonAttestation(mandate.pa, { origin: config.origin, nowSec, clockSkewSec: skew, issuers: config.personIssuers, mandateIss: mandate.iss, mandateSub: mandate.sub, mandateExp: mandate.exp });
  if (!person.ok) return deny("PERSON_INVALID");

  let requestOrigin: string;
  try {
    requestOrigin = new URL(request.url).origin;
  } catch {
    return deny("AUD_MISMATCH");
  }
  if (mandate.aud !== config.origin || requestOrigin !== config.origin) return deny("AUD_MISMATCH");
  if (nowSec < mandate.nbf - skew || mandate.iat > nowSec + skew) return deny("NOT_YET_VALID");
  if (nowSec >= mandate.exp + skew || nowSec >= mandate.tend + skew) return deny("EXPIRED");
  const maxLife = config.maxLifetimeSec ?? DEFAULT_MAX_LIFETIME_SEC;
  const maxTask = config.maxTaskSec ?? DEFAULT_MAX_TASK_SEC;
  if (mandate.exp - mandate.nbf > maxLife || mandate.tend - mandate.tbeg > maxTask) return deny("LIFETIME_TOO_LONG");

  const signature = await checkHttpSignature(request, mandate.agentPublic, mandate.agentKeyId, now, skew, maxBodyBytes);
  if (!signature.ok) return deny(signature.code);
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) return deny("REQUEST_INVALID");
  const bytes = await readBody(request, maxBodyBytes);
  if (!bytes) return deny("BODY_TOO_LARGE");
  const parsed = parseReservationBody(bytes);
  if (!parsed.ok) return deny(parsed.code);
  const taskCode = reservationAllowed(mandate, parsed.body);
  if (taskCode) return deny(taskCode);

  const admitted = await store.admit({
    bound: bindOwner(mandate, person.person.iss, person.person.sub),
    jti: mandate.jti,
    tokenHash: mandate.tokenHash,
    nonce: signature.nonce,
    // +1 covers the last second in which the signature check still passes, as in the v0 verifier.
    nonceTtlSec: Math.max(signature.expiresSec - nowSec + skew + 1, 1),
    clockSkewSec: skew,
    facility: parsed.body.facility,
    slot: parsed.body.slot,
    seats: parsed.body.seats,
    operationId: parsed.body.operationId,
    contentHash: await reservationContentHash(parsed.body),
    onePerPerson: config.onePerPerson === true,
    personKey: `${person.person.iss}\u0000${person.person.sub}`,
    taskSlotKey: actionCountKey(mandate.iss, mandate.aud, mandate.tid),
    minSwitchSec: onlineSwitch(config),
  });
  if (!admitted.ok) return deny(admitted.code);
  const httpStatus = admitted.value.status === "pending" ? 202 : 200;
  return { ok: true, httpStatus, receipt: admitted.value, body: parsed.body, taskRef: admitted.value.taskRef };
}
