import type { AuditInclusionProof, OnlineActor, OnlineResult, OnlineStoreV1, SignedAuditEntry, SignedReceiptProof, SignedTreeHead, Store } from "@task-mandate/core";

/** Rows returned by a `pg.Pool`-compatible driver. `BIGINT` may arrive as a string. */
export interface PgQueryResult<R extends Record<string, unknown> = Record<string, unknown>> {
  rows: R[];
  rowCount: number | null;
}

/** Subset of `pg.PoolClient` used by this package. */
export interface PgClientLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<R>>;
  release(err?: Error | boolean): void;
}

/** Subset of `pg.Pool`. A real `pg.Pool` is assignable to this type. */
export interface PgPoolLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<R>>;
  connect(): Promise<PgClientLike>;
}

export interface PgStoreOptions {
  /** `Date` or Unix epoch milliseconds, matching `Date.now()`. */
  now?: () => Date | number;
  schema?: string;
  keyPrefix?: string;
}

export interface PgStore extends Store {
  cleanup(nowSec?: number): Promise<void>;
}

export interface PgSeatSeed {
  facility: string;
  slot: string;
  capacity: number;
}

export interface PgOnlineStoreOptions {
  auditPrivateKey: JsonWebKey;
  /** `Date` or Unix epoch milliseconds, matching `Date.now()`. */
  now?: () => Date | number;
  clockSkewSec?: number;
  origin?: string;
  authorityId?: string;
  seats?: Record<string, Record<string, number>> | readonly PgSeatSeed[];
  schema?: string;
  keyPrefix?: string;
  maxNonces?: number;
  maxNoncesPerTask?: number;
}

export interface AuditMeta {
  origin?: string;
  authorityId?: string;
}

export interface TaskAuditBundle {
  entries: SignedAuditEntry[];
  proofs: AuditInclusionProof[];
  treeHead: SignedTreeHead;
  publicKey: JsonWebKey;
}

export interface ConsistencyBundle {
  from: number;
  to: number;
  proof: string[];
  treeHead: SignedTreeHead;
  publicKey: JsonWebKey;
}

export interface AuditKeyRecord {
  keyId: string;
  publicKey: JsonWebKey;
  active: boolean;
  createdAt: number;
  retiredAtTreeSize?: number;
}

/** Budget snapshot used by the online conformance harness. */
export interface OnlineInspect {
  pending: number;
  confirmed: number;
  generation: number;
  status: string;
}

export interface PgOnlineStore extends OnlineStoreV1 {
  readonly auditKeyId: string;
  readonly auditPublicKey: JsonWebKey;
  setKeyActive(keyId: string, active: boolean): Promise<void>;
  cleanup(nowSec?: number, skewSec?: number): Promise<void>;
  setWritesOpen(open: boolean): Promise<void>;
  setOutage(on: boolean): Promise<void>;
  seedSeats(facility: string, slot: string, capacity: number): Promise<void>;
  seatRemaining(facility: string, slot: string): Promise<number | undefined>;
  personState(personKey: string): Promise<string | undefined>;
  inspect(taskRef: string): Promise<OnlineInspect | undefined>;
  readTreeHead(meta?: AuditMeta): Promise<OnlineResult<{ treeHead: SignedTreeHead; publicKey: JsonWebKey }>>;
  readTaskAudit(taskRef: string, meta?: AuditMeta): Promise<OnlineResult<TaskAuditBundle>>;
  readReceiptProof(receiptId: string, status: "confirmed" | "aborted"): Promise<OnlineResult<SignedReceiptProof>>;
  readLeafProof(actor: OnlineActor, leafIndex: number): Promise<OnlineResult<SignedReceiptProof & { publicKey: JsonWebKey }>>;
  readConsistency(fromSize: number, toSize?: number, meta?: AuditMeta): Promise<OnlineResult<ConsistencyBundle>>;
  listAuditPublicKeys(): Promise<AuditKeyRecord[]>;
}
