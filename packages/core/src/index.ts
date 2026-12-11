import type { Decision, RoutePolicy, Store, VerifierConfig } from "./types.js";
import { verifyRequest as verifyRequestFull } from "./verify.js";

export { type AuditPinResult, type AuditPinState, verifyPinnedReceipt, verifyPinnedTreeHead } from "./audit-pin.js";
export { clientAddressKey } from "./client-key.js";
export { assertVerifierConfig, DEFAULT_CLOCK_SKEW_SEC } from "./config.js";
export { TaskMandateError, type TaskMandateErrorCode } from "./error.js";
export { type IssueInput, issueMandate } from "./issue.js";
export { normalizePublicJwk, thumbprint } from "./jwk.js";
export { personIssuerFromJwks } from "./jwks.js";
export { decodeMandateUnverified } from "./mandate.js";
export { buildConsistencyProof, buildInclusionProof, consistencyProofRanges, EMPTY_TREE_HASH, inclusionProofRanges, merkleLeafHash, merkleNodeHash, merkleRoot, merkleSplitSize, verifyConsistencyProof, verifyInclusionProof } from "./merkle.js";
export {
  AUDIT_ENTRY_SIG_DOMAIN,
  AUDIT_LEAF_DOMAIN,
  AUDIT_STH_SIG_DOMAIN,
  AUDIT_TASK_GENESIS_DOMAIN,
  type AuditEntryBody,
  type AuditEventKind,
  type AuditInclusionProof,
  type AuditPublicKeyInput,
  auditEntryPreimage,
  auditEntrySignInput,
  auditSthSignInput,
  type SignedAuditEntry,
  type SignedReceiptProof,
  type SignedTreeHead,
  signAuditEntry,
  signTreeHead,
  taskAuditGenesisHash,
  taskAuditGenesisInput,
  verifyAuditConsistency,
  verifyAuditEntry,
  verifyReceiptProof,
  verifySignedTreeHead,
  verifyTaskAuditChain,
} from "./online-audit.js";
export { canonicalJson, onlineKeyIds, onlineTokenHash, reservationContentHash, sameBound } from "./online-canon.js";
export { openOnlineMandate } from "./online-claims.js";
export { assertOnlineConfig, assertOnlineStore } from "./online-config.js";
export { issueOnlineMandate, type OnlineIssueInput } from "./online-issue.js";
export { bindOwner, parseReservationBody } from "./online-policy.js";
export type {
  AdmitInput,
  OnlineActor,
  OnlineAdmission,
  OnlineBound,
  OnlineCode,
  OnlineReceipt,
  OnlineResult,
  OnlineStoreV1,
  OnlineVerdict,
  OnlineVerifierConfig,
  ReadTaskInput,
  ReceiptInput,
  RegisterChunkInput,
  RegisteredTask,
  RegisterTaskInput,
  ReservationBody,
  RevokeResult,
  RevokeTaskInput,
  TaskView,
} from "./online-types.js";
export { onlineFail, onlineHttpStatus } from "./online-types.js";
export { verifyOnlineRequest } from "./online-verify.js";
export { issuePersonAttestation, pairwiseId } from "./person.js";
export { ISSUER_PREFIX, ONLINE_BODY, ONLINE_CLAIM, ONLINE_CONSTRAINT, ONLINE_ERROR_VERSION, ONLINE_JWK, ONLINE_PATH, ONLINE_PROFILE, ONLINE_TASK, PROFILE, PROFILE_V1, SIGNATURE_MAX_AGE_SEC } from "./profile.js";
export type { LeasePlan, RenewStep } from "./renew.js";
export { nextRenewal } from "./renew.js";
export { memoryStore } from "./store.js";
export type {
  Decision,
  Limits,
  PersonIssuer,
  PersonSlotClaim,
  RateLimiter,
  ReasonCode,
  RoutePolicy,
  Store,
  Task,
  VerifierConfig,
} from "./types.js";

/** Verify a signed request. An allow decision leaves out the internal action-consumed flag. */
export async function verifyRequest(request: Request, config: VerifierConfig, route: RoutePolicy, store: Store, now?: Date): Promise<Decision> {
  const outcome = await verifyRequestFull(request, config, route, store, now);
  if (outcome.decision !== "allow") return outcome;
  const { actionConsumed: _actionConsumed, ...decision } = outcome;
  return decision;
}
