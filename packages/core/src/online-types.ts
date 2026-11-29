import type { PersonIssuer } from "./types.js";

/** Pilot deny and failure codes. v0 `ReasonCode` is unchanged. */
export type OnlineCode =
  | "NO_MANDATE"
  | "MANDATE_MALFORMED"
  | "MANDATE_SIG_INVALID"
  | "ISSUER_NOT_TRUSTED"
  | "AUD_MISMATCH"
  | "NOT_YET_VALID"
  | "EXPIRED"
  | "LIFETIME_TOO_LONG"
  | "SIG_MISSING"
  | "KEY_MISMATCH"
  | "SIG_INVALID"
  | "BODY_TOO_LARGE"
  | "REPLAY"
  | "TASK_NOT_ALLOWED"
  | "LIMIT_EXCEEDED"
  | "PERSON_REQUIRED"
  | "PERSON_INVALID"
  | "SUPERSEDED"
  | "PROFILE_UNSUPPORTED"
  | "CONSTRAINT_UNSUPPORTED"
  | "TASK_INACTIVE"
  | "TASK_REVOKED"
  | "CHUNK_UNREGISTERED"
  | "KEY_INACTIVE"
  | "REQUEST_INVALID"
  | "AUTH_REQUIRED"
  | "IDEMPOTENCY_CONFLICT"
  | "STATUS_UNAVAILABLE"
  | "NOT_FOUND"
  | "RATE_LIMITED";

/** Who may call a management operation. An agent key is not a management actor. */
export type OnlineActor = { kind: "owner"; iss: string; sub: string } | { kind: "issuer"; iss: string; aud: string } | { kind: "agent"; keyId: string };

/** Fields fixed when the owner consents. Later chunks must match. */
export interface OnlineBound {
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
  ownerIss: string;
  ownerSub: string;
  constraints: readonly string[];
}

/** Reservation JSON after one parse. */
export interface ReservationBody {
  facility: string;
  slot: string;
  seats: number;
  operationId: string;
}

/** Receipt stored for one operation. Seat changes happen only at commit. */
export interface OnlineReceipt {
  receiptId: string;
  taskRef: string;
  operationId: string;
  generation: number;
  status: "pending" | "confirmed" | "aborted";
  contentHash: string;
  facility: string;
  slot: string;
  seats: number;
}

export interface RegisteredTask {
  taskRef: string;
  taskKey: string;
  generation: number;
  status: "active" | "revoked";
  bound: OnlineBound;
}

export interface TaskView {
  taskRef: string;
  status: "active" | "revoked";
  generation: number;
  revokedAt: number | null;
  bound: OnlineBound;
  receipts: readonly OnlineReceipt[];
}

export interface RevokeResult {
  taskRef: string;
  generation: number;
  revokedAt: number;
  status: "revoked";
}

export type OnlineResult<T> = { ok: true; value: T; httpStatus: number } | { ok: false; code: OnlineCode; httpStatus: number };

export interface RegisterTaskInput {
  actor: OnlineActor;
  bound: OnlineBound;
}

export interface RegisterChunkInput {
  actor: OnlineActor;
  taskRef: string;
  jti: string;
  tokenHash: string;
  nbf: number;
  exp: number;
  bound: OnlineBound;
}

export interface AdmitInput {
  bound: OnlineBound;
  jti: string;
  tokenHash: string;
  nonce: string;
  nonceTtlSec: number;
  clockSkewSec: number;
  facility: string;
  slot: string;
  seats: number;
  operationId: string;
  contentHash: string;
  onePerPerson: boolean;
  personKey?: string;
  taskSlotKey: string;
  minSwitchSec: number;
}

export interface RevokeTaskInput {
  actor: OnlineActor;
  taskRef: string;
}

export interface ReadTaskInput {
  actor: OnlineActor;
  taskRef: string;
}

export interface ReceiptInput {
  receiptId: string;
}

/**
 * Shared strongly consistent store for the pilot.
 * A v0 `Store` does not implement this interface.
 */
export interface OnlineStoreV1 {
  registerTask(input: RegisterTaskInput): Promise<OnlineResult<RegisteredTask>>;
  registerChunk(input: RegisterChunkInput): Promise<OnlineResult<{ jti: string; taskRef: string }>>;
  admit(input: AdmitInput): Promise<OnlineResult<OnlineReceipt>>;
  revokeTask(input: RevokeTaskInput): Promise<OnlineResult<RevokeResult>>;
  readTask(input: ReadTaskInput): Promise<OnlineResult<TaskView>>;
  commitReservation(input: ReceiptInput): Promise<OnlineResult<OnlineReceipt>>;
  releaseReservation(input: ReceiptInput): Promise<OnlineResult<OnlineReceipt>>;
}

/** Site settings for the pilot verifier. `store` is required and must be `OnlineStoreV1`. */
export interface OnlineVerifierConfig {
  origin: string;
  authorityIds: readonly string[];
  personIssuers: readonly PersonIssuer[];
  clockSkewSec?: number;
  maxLifetimeSec?: number;
  maxTaskSec?: number;
  trustedIssuers?: readonly string[];
  onePerPerson?: boolean;
  minSwitchSec?: number;
  maxBodyBytes?: number;
  /** Constraints this operator can enforce. Defaults to the three pilot constraints. */
  supportedConstraints?: readonly string[];
}

/** Successful online admission. Seat commit is a separate store call. */
export interface OnlineAdmission {
  ok: true;
  httpStatus: 200 | 202;
  receipt: OnlineReceipt;
  body: ReservationBody;
  taskRef: string;
}

export type OnlineVerdict = OnlineAdmission | { ok: false; code: OnlineCode; httpStatus: number };

/** Map a pilot code to the HTTP status the profile assigns. */
export function onlineHttpStatus(code: OnlineCode): 400 | 401 | 403 | 404 | 409 | 429 | 503 {
  switch (code) {
    case "REQUEST_INVALID":
      return 400;
    case "NO_MANDATE":
    case "AUTH_REQUIRED":
      return 401;
    case "NOT_FOUND":
      return 404;
    case "IDEMPOTENCY_CONFLICT":
      return 409;
    case "STATUS_UNAVAILABLE":
      return 503;
    case "RATE_LIMITED":
      return 429;
    default:
      return 403;
  }
}

export function onlineFail(code: OnlineCode): { ok: false; code: OnlineCode; httpStatus: number } {
  return { ok: false, code, httpStatus: onlineHttpStatus(code) };
}
