import { createHash, createPrivateKey, generateKeyPairSync, type KeyObject, sign as nodeSign } from "node:crypto";
import {
  type AuditEntryBody,
  type AuditInclusionProof,
  auditEntryPreimage,
  auditEntrySignInput,
  auditSthSignInput,
  canonicalJson,
  consistencyProofRanges,
  EMPTY_TREE_HASH,
  inclusionProofRanges,
  merkleSplitSize,
  normalizePublicJwk,
  type OnlineActor,
  type OnlineResult,
  onlineFail,
  type SignedAuditEntry,
  type SignedReceiptProof,
  type SignedTreeHead,
  TaskMandateError,
  taskAuditGenesisInput,
} from "@task-mandate/core";
import { normalizePrivateJwk } from "@task-mandate/core/internal";
import { manageAllowed } from "./access.js";
import { loadTaskByRef, many, nowSec, num, one, type PilotCtx, text, tx, writesAvailable } from "./db.js";
import { noteLeafHash, verifiedLeafHashes } from "./leaf-cache.js";

export interface AuditSigner {
  readonly keyId: string;
  readonly publicKey: JsonWebKey;
  signText(input: string): string;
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

function sha256B64Url(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("base64url");
}

function jwkThumbprintSync(publicKey: JsonWebKey): string {
  const pub = normalizePublicJwk(publicKey);
  return sha256B64Url(canonicalJson({ crv: pub.crv, kty: pub.kty, x: pub.x }));
}

function signStringSync(key: KeyObject, input: string): string {
  return nodeSign(null, Buffer.from(input, "utf8"), key).toString("base64url");
}

function signerFromKey(keyObject: KeyObject, publicKey: JsonWebKey): AuditSigner {
  return { keyId: jwkThumbprintSync(publicKey), publicKey, signText: (input: string) => signStringSync(keyObject, input) };
}

/** Persistent Ed25519 signer. A missing or unusable key is a configuration error. */
export function createAuditSigner(privateKeyJwk?: JsonWebKey): AuditSigner {
  if (privateKeyJwk === undefined || privateKeyJwk === null) throw new TaskMandateError("CONFIG_INVALID", "audit private key is required");
  try {
    const normalized = normalizePrivateJwk(privateKeyJwk);
    const publicKey = normalizePublicJwk(normalized);
    const keyObject = createPrivateKey({ key: normalized as Record<string, unknown>, format: "jwk" });
    return signerFromKey(keyObject, publicKey);
  } catch (error) {
    if (error instanceof TaskMandateError && error.code === "CONFIG_INVALID") throw error;
    if (error instanceof TaskMandateError && error.code === "KEY_INVALID") throw new TaskMandateError("CONFIG_INVALID", error.message);
    throw new TaskMandateError("CONFIG_INVALID", "audit private key is invalid");
  }
}

/** In-memory signer for tests. Production stores must pass an explicit key instead. */
export function createEphemeralAuditSigner(): AuditSigner {
  const pair = generateKeyPairSync("ed25519");
  const exported = pair.publicKey.export({ format: "jwk" }) as JsonWebKey;
  return signerFromKey(pair.privateKey, normalizePublicJwk(exported));
}

function syncNodeHash(left: string, right: string): string {
  const leftBytes = Buffer.from(left, "base64url");
  const rightBytes = Buffer.from(right, "base64url");
  return sha256B64Url(Buffer.concat([Buffer.from([0x01]), leftBytes, rightBytes]));
}

function rangeRoot(hashes: readonly string[], start: number, end: number, memo: Map<string, string>): string {
  const count = end - start;
  if (count <= 0) return EMPTY_TREE_HASH;
  if (count === 1) return hashes[start];
  const key = `${start}:${end}`;
  const cached = memo.get(key);
  if (cached !== undefined) return cached;
  const split = merkleSplitSize(count);
  const combined = syncNodeHash(rangeRoot(hashes, start, start + split, memo), rangeRoot(hashes, start + split, end, memo));
  memo.set(key, combined);
  return combined;
}

function resolveMeta(ctx: PilotCtx, meta?: AuditMeta): { origin: string; authorityId: string } {
  if (meta?.origin && meta?.authorityId) return { origin: meta.origin, authorityId: meta.authorityId };
  if (ctx.origin && ctx.authorityId) return { origin: meta?.origin ?? ctx.origin, authorityId: meta?.authorityId ?? ctx.authorityId };
  const row = one(ctx.db, "SELECT origin, authority_id FROM online_audit_log ORDER BY leaf_index ASC LIMIT 1");
  return { origin: meta?.origin ?? ctx.origin ?? (row ? text(row.origin) : ""), authorityId: meta?.authorityId ?? ctx.authorityId ?? (row ? text(row.authority_id) : "") };
}

// Another process on the same database may have rotated the audit key. A retired key signs nothing new.
function assertOwnKeyActive(ctx: PilotCtx): void {
  const own = one(ctx.db, "SELECT active FROM online_audit_keys WHERE key_id = ?", ctx.audit.keyId);
  if (own && num(own.active) !== 1) throw new Error("audit signing key is retired");
}

function signHeadSync(ctx: PilotCtx, treeSize: number, rootHash: string, meta: { origin: string; authorityId: string }): SignedTreeHead {
  assertOwnKeyActive(ctx);
  const head = { version: 1 as const, origin: meta.origin, authorityId: meta.authorityId, treeSize, rootHash, at: nowSec(ctx) };
  return { ...head, keyId: ctx.audit.keyId, signature: ctx.audit.signText(auditSthSignInput(head)) };
}

function allLeafHashes(ctx: PilotCtx): string[] {
  return verifiedLeafHashes(ctx);
}

function rowToEntry(row: Record<string, unknown>): SignedAuditEntry {
  return { body: JSON.parse(text(row.body_json)) as AuditEntryBody, leafHash: text(row.leaf_hash), keyId: text(row.key_id), signature: text(row.signature) };
}

/** Append a signed audit leaf inside the caller's active SQLite transaction. */
export function appendAuditEntry(ctx: PilotCtx, input: Omit<AuditEntryBody, "version" | "leafIndex" | "taskSeq" | "prevTaskHash">): SignedAuditEntry {
  assertOwnKeyActive(ctx);
  const nextRow = one(ctx.db, "SELECT COALESCE(MAX(leaf_index), -1) + 1 AS next_idx FROM online_audit_log");
  const leafIndex = nextRow ? num(nextRow.next_idx) : 0;
  const prevRow = one(ctx.db, "SELECT task_seq, leaf_hash FROM online_audit_log WHERE task_ref = ? ORDER BY task_seq DESC LIMIT 1", input.taskRef);
  const taskSeq = prevRow ? num(prevRow.task_seq) + 1 : 1;
  const prevTaskHash = prevRow ? text(prevRow.leaf_hash) : sha256B64Url(taskAuditGenesisInput(input.origin, input.authorityId, input.taskRef));

  const body: AuditEntryBody = {
    version: 1,
    leafIndex,
    taskRef: input.taskRef,
    taskSeq,
    prevTaskHash,
    event: input.event,
    origin: input.origin,
    authorityId: input.authorityId,
    generation: input.generation,
    at: input.at,
    ...(input.receiptId !== undefined ? { receiptId: input.receiptId } : {}),
    ...(input.operationId !== undefined ? { operationId: input.operationId } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.contentHash !== undefined ? { contentHash: input.contentHash } : {}),
    ...(input.facility !== undefined ? { facility: input.facility } : {}),
    ...(input.slot !== undefined ? { slot: input.slot } : {}),
    ...(input.seats !== undefined ? { seats: input.seats } : {}),
  };

  const preimage = auditEntryPreimage(body);
  const bodyJson = canonicalJson(body);
  const leafHash = sha256B64Url(Buffer.concat([Buffer.from([0x00]), Buffer.from(preimage, "utf8")]));
  const signature = ctx.audit.signText(auditEntrySignInput(leafHash));
  const receiptId = input.receiptId ?? null;

  ctx.db
    .prepare(
      `INSERT INTO online_audit_log (
        leaf_index, task_ref, task_seq, prev_task_hash, event, origin, authority_id, generation, at, body_json, leaf_hash, key_id, signature, receipt_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(leafIndex, body.taskRef, taskSeq, prevTaskHash, body.event, body.origin, body.authorityId, body.generation, body.at, bodyJson, leafHash, ctx.audit.keyId, signature, receiptId);
  noteLeafHash(ctx, leafIndex, leafHash);

  return { body, leafHash, keyId: ctx.audit.keyId, signature };
}

export function readTreeHead(ctx: PilotCtx, meta?: AuditMeta): OnlineResult<{ treeHead: SignedTreeHead; publicKey: JsonWebKey }> {
  return tx(ctx.db, () => {
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    const hashes = allLeafHashes(ctx);
    const rootHash = rangeRoot(hashes, 0, hashes.length, new Map());
    const treeHead = signHeadSync(ctx, hashes.length, rootHash, resolveMeta(ctx, meta));
    return { ok: true as const, httpStatus: 200, value: { treeHead, publicKey: ctx.audit.publicKey } };
  });
}

export function readTaskAudit(ctx: PilotCtx, taskRef: string, meta?: AuditMeta): OnlineResult<TaskAuditBundle> {
  return tx(ctx.db, () => {
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    const hashes = allLeafHashes(ctx);
    const memo = new Map<string, string>();
    const rootHash = rangeRoot(hashes, 0, hashes.length, memo);
    const rows = many(ctx.db, "SELECT body_json, leaf_hash, key_id, signature FROM online_audit_log WHERE task_ref = ? ORDER BY task_seq ASC", taskRef);
    const entries = rows.map(rowToEntry);
    const proofs: AuditInclusionProof[] = entries.map((entry) => ({ leafIndex: entry.body.leafIndex, treeSize: hashes.length, path: inclusionProofRanges(entry.body.leafIndex, hashes.length).map(([start, end]) => rangeRoot(hashes, start, end, memo)) }));
    const treeHead = signHeadSync(ctx, hashes.length, rootHash, entries[0] ? { origin: entries[0].body.origin, authorityId: entries[0].body.authorityId } : resolveMeta(ctx, meta));
    return { ok: true as const, httpStatus: 200, value: { entries, proofs, treeHead, publicKey: ctx.audit.publicKey } };
  });
}

export function readReceiptProof(ctx: PilotCtx, receiptId: string, status: "confirmed" | "aborted"): OnlineResult<SignedReceiptProof> {
  return tx(ctx.db, () => {
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    const event = `reservation.${status}`;
    const matchRow = one(ctx.db, "SELECT body_json, leaf_hash, key_id, signature FROM online_audit_log WHERE receipt_id = ? AND event = ? LIMIT 1", receiptId, event);
    if (!matchRow) return onlineFail("NOT_FOUND");
    const entry = rowToEntry(matchRow);
    const hashes = allLeafHashes(ctx);
    const memo = new Map<string, string>();
    const rootHash = rangeRoot(hashes, 0, hashes.length, memo);
    const path = inclusionProofRanges(entry.body.leafIndex, hashes.length).map(([start, end]) => rangeRoot(hashes, start, end, memo));
    const treeHead = signHeadSync(ctx, hashes.length, rootHash, { origin: entry.body.origin, authorityId: entry.body.authorityId });
    return { ok: true as const, httpStatus: 200, value: { entry, inclusion: { leafIndex: entry.body.leafIndex, treeSize: hashes.length, path }, treeHead } };
  });
}

export function readLeafProof(ctx: PilotCtx, actor: OnlineActor, leafIndex: number): OnlineResult<SignedReceiptProof & { publicKey: JsonWebKey }> {
  return tx(ctx.db, () => {
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    const row = one(ctx.db, "SELECT task_ref, body_json, leaf_hash, key_id, signature FROM online_audit_log WHERE leaf_index = ?", leafIndex);
    const task = row ? loadTaskByRef(ctx.db, text(row.task_ref)) : undefined;
    const denied = manageAllowed(actor, task);
    if (denied || !row) return denied ?? onlineFail("NOT_FOUND");
    const entry = rowToEntry(row);
    const hashes = allLeafHashes(ctx);
    const memo = new Map<string, string>();
    const rootHash = rangeRoot(hashes, 0, hashes.length, memo);
    const path = inclusionProofRanges(entry.body.leafIndex, hashes.length).map(([start, end]) => rangeRoot(hashes, start, end, memo));
    const treeHead = signHeadSync(ctx, hashes.length, rootHash, { origin: entry.body.origin, authorityId: entry.body.authorityId });
    return { ok: true as const, httpStatus: 200, value: { entry, inclusion: { leafIndex: entry.body.leafIndex, treeSize: hashes.length, path }, treeHead, publicKey: ctx.audit.publicKey } };
  });
}

export function readConsistency(ctx: PilotCtx, fromSize: number, toSize?: number, meta?: AuditMeta): OnlineResult<ConsistencyBundle> {
  return tx(ctx.db, () => {
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    const hashes = allLeafHashes(ctx);
    const second = toSize ?? hashes.length;
    if (!Number.isSafeInteger(fromSize) || fromSize < 0 || !Number.isSafeInteger(second) || second < fromSize || second > hashes.length) {
      return onlineFail("REQUEST_INVALID");
    }
    const memo = new Map<string, string>();
    const slice = hashes.slice(0, second);
    const rootHash = rangeRoot(slice, 0, second, memo);
    const proof = consistencyProofRanges(fromSize, second).map(([start, end]) => rangeRoot(slice, start, end, memo));
    const treeHead = signHeadSync(ctx, second, rootHash, resolveMeta(ctx, meta));
    return { ok: true as const, httpStatus: 200, value: { from: fromSize, to: second, proof, treeHead, publicKey: ctx.audit.publicKey } };
  });
}
