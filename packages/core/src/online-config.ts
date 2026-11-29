import { assertVerifierConfig, DEFAULT_CLOCK_SKEW_SEC, DEFAULT_MIN_SWITCH_SEC } from "./config.js";
import { TaskMandateError } from "./error.js";
import type { OnlineStoreV1, OnlineVerifierConfig } from "./online-types.js";
import { ONLINE_CONSTRAINT } from "./profile.js";

const ONLINE_METHODS = ["registerTask", "registerChunk", "admit", "revokeTask", "readTask", "commitReservation", "releaseReservation"] as const;
const V0_METHODS = ["claimNonce", "consumeAction", "refundAction", "claimPersonSlot"] as const;

export const PILOT_CONSTRAINTS = [ONLINE_CONSTRAINT.state, ONLINE_CONSTRAINT.schema, ONLINE_CONSTRAINT.budget] as const;

/** Reject a v0 store or a missing pilot store before any request is judged. */
export function assertOnlineStore(store: unknown): asserts store is OnlineStoreV1 {
  if (store === undefined || store === null) throw new TaskMandateError("STORE_REQUIRED", "OnlineStoreV1 is required");
  if (typeof store !== "object") throw new TaskMandateError("CONFIG_INVALID", "OnlineStoreV1 is required");
  const candidate = store as Record<string, unknown>;
  const hybrid = V0_METHODS.some((name) => typeof candidate[name] === "function");
  const ready = ONLINE_METHODS.every((name) => typeof candidate[name] === "function");
  if (hybrid || !ready) throw new TaskMandateError("CONFIG_INVALID", "v0 Store cannot be used on the online path");
}

/** Reject pilot configuration that would disagree with the profile. */
export function assertOnlineConfig(config: OnlineVerifierConfig, store: unknown): asserts store is OnlineStoreV1 {
  if (!Array.isArray(config.authorityIds) || config.authorityIds.length === 0 || config.authorityIds.some((id) => typeof id !== "string" || id === "")) {
    throw new TaskMandateError("CONFIG_INVALID", "authorityIds must list at least one authority");
  }
  const supported = config.supportedConstraints ?? PILOT_CONSTRAINTS;
  if (supported.length === 0 || supported.some((item) => typeof item !== "string" || item === "")) {
    throw new TaskMandateError("CONFIG_INVALID", "supportedConstraints must be non-empty strings");
  }
  assertVerifierConfig({
    origin: config.origin,
    clockSkewSec: config.clockSkewSec,
    maxLifetimeSec: config.maxLifetimeSec,
    maxTaskSec: config.maxTaskSec,
    maxBodyBytes: config.maxBodyBytes,
    minSwitchSec: config.minSwitchSec,
    trustedIssuers: config.trustedIssuers,
    personIssuers: config.personIssuers,
    requirePerson: true,
    onePerPerson: config.onePerPerson,
  });
  assertOnlineStore(store);
}

export function onlineSkew(config: OnlineVerifierConfig): number {
  return config.clockSkewSec ?? DEFAULT_CLOCK_SKEW_SEC;
}

export function onlineSwitch(config: OnlineVerifierConfig): number {
  return config.minSwitchSec ?? DEFAULT_MIN_SWITCH_SEC;
}
