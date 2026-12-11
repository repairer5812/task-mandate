import { type AuditEntryBody, buildConsistencyProof, buildInclusionProof, canonicalJson, EMPTY_TREE_HASH, merkleRoot, type OnlineActor, type OnlineResult, onlineFail, type SignedAuditEntry, type SignedReceiptProof, type SignedTreeHead, signAuditEntry, signTreeHead, taskAuditGenesisHash } from "@task-mandate/core";
import { manageAllowed } from "./online-access.js";
import { auditLock, loadTaskByRef, nowSec, type OnlineCtx, writesOpen } from "./online-ctx.js";
import { advisoryLock, num, one, text, withReadTx } from "./sql.js";
import type { AuditMeta, ConsistencyBundle, PgClientLike, PgPoolLike, TaskAuditBundle } from "./types.js";

type AuditAppend = Omit<AuditEntryBody, "version" | "leafIndex" | "taskSeq" | "prevTaskHash">;

interface HeadMeta {
  origin: string;
  authorityId: string;
}

/** Append one signed leaf. Caller holds the business transaction. Audit lock is last. */
export async function appendAuditEntry(ctx: OnlineCtx, client: PgClientLike, input: AuditAppend): Promise<SignedAuditEntry> {
  await advisoryLock(client, auditLock(ctx));
  await assertOwnKeyActive(ctx, client);
  const nextRow = await one(client, `SELECT COALESCE(MAX(leaf_index), -1) + 1 AS next_idx FROM ${ctx.tables.auditLog}`);
  const leafIndex = nextRow ? num(nextRow.next_idx) : 0;
  const prevRow = await one(client, `SELECT task_seq, leaf_hash FROM ${ctx.tables.auditLog} WHERE task_ref = $1 ORDER BY task_seq DESC LIMIT 1`, [input.taskRef]);
  const taskSeq = prevRow ? num(prevRow.task_seq) + 1 : 1;
  const prevTaskHash = prevRow ? text(prevRow.leaf_hash) : await taskAuditGenesisHash(input.origin, input.authorityId, input.taskRef);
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
  const signed = await signAuditEntry(body, ctx.auditPrivateKey);
  await client.query(
    `INSERT INTO ${ctx.tables.auditLog} (
      leaf_index, task_ref, task_seq, prev_task_hash, event, origin, authority_id, generation, at, receipt_id, body_json, leaf_hash, key_id, signature
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [leafIndex, body.taskRef, taskSeq, prevTaskHash, body.event, body.origin, body.authorityId, body.generation, body.at, body.receiptId ?? null, canonicalJson(body), signed.leafHash, signed.keyId, signed.signature],
  );
  const hashes = await hashesOf(client, ctx.tables.auditLog);
  await client.query(`UPDATE ${ctx.tables.meta} SET audit_tree_size = $1, audit_root_hash = $2 WHERE id = 1`, [hashes.length, await merkleRoot(hashes)]);
  return signed;
}

async function hashesOf(client: PgClientLike, table: string): Promise<string[]> {
  const result = await client.query(`SELECT leaf_hash FROM ${table} ORDER BY leaf_index ASC`);
  return result.rows.map((row) => text(row.leaf_hash));
}

function entryOf(row: Record<string, unknown>): SignedAuditEntry {
  return { body: JSON.parse(text(row.body_json)) as AuditEntryBody, leafHash: text(row.leaf_hash), keyId: text(row.key_id), signature: text(row.signature) };
}

async function resolveMeta(ctx: OnlineCtx, client: PgClientLike, meta?: AuditMeta): Promise<HeadMeta> {
  if (meta?.origin && meta.authorityId) return { origin: meta.origin, authorityId: meta.authorityId };
  if (ctx.origin && ctx.authorityId) return { origin: meta?.origin ?? ctx.origin, authorityId: meta?.authorityId ?? ctx.authorityId };
  const row = await one(client, `SELECT origin, authority_id FROM ${ctx.tables.auditLog} ORDER BY leaf_index ASC LIMIT 1`);
  return { origin: meta?.origin ?? (ctx.origin || (row ? text(row.origin) : "")), authorityId: meta?.authorityId ?? (ctx.authorityId || (row ? text(row.authority_id) : "")) };
}

async function assertOwnKeyActive(ctx: OnlineCtx, client: PgClientLike | PgPoolLike): Promise<void> {
  const own = await one(client, `SELECT active FROM ${ctx.tables.auditKeys} WHERE key_id = $1`, [ctx.auditKeyId]);
  if (own && own.active !== true) throw new Error("audit signing key is retired");
}

// Another store on the same database may have rotated the audit key. A retired key signs nothing new.
async function signedHead(ctx: OnlineCtx, client: PgClientLike, treeSize: number, rootHash: string, meta: HeadMeta): Promise<SignedTreeHead> {
  // Checked in the same snapshot as the tree size. If the key is active in that snapshot, the size is at most the
  // size any later rotation records, so pinned verifiers still accept the head. No second pool connection is held.
  await assertOwnKeyActive(ctx, client);
  return signTreeHead({ version: 1, origin: meta.origin, authorityId: meta.authorityId, treeSize, rootHash, at: nowSec(ctx) }, ctx.auditPrivateKey);
}

export function readTreeHead(ctx: OnlineCtx, meta?: AuditMeta): Promise<OnlineResult<{ treeHead: SignedTreeHead; publicKey: JsonWebKey }>> {
  return withReadTx(ctx.pool, async (client) => {
    if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
    const row = await one(client, `SELECT audit_tree_size, audit_root_hash FROM ${ctx.tables.meta} WHERE id = 1`);
    let treeSize = row ? num(row.audit_tree_size) : 0;
    let rootHash = row && typeof row.audit_root_hash === "string" && row.audit_root_hash !== "" ? text(row.audit_root_hash) : EMPTY_TREE_HASH;
    // A database written by 0.3.0 has leaves but no stored size and root until the next append. Recompute then.
    const leaves = await one(client, `SELECT COALESCE(MAX(leaf_index) + 1, 0) AS n FROM ${ctx.tables.auditLog}`);
    if ((leaves ? num(leaves.n) : 0) !== treeSize) {
      const hashes = await hashesOf(client, ctx.tables.auditLog);
      treeSize = hashes.length;
      rootHash = await merkleRoot(hashes);
    }
    const treeHead = await signedHead(ctx, client, treeSize, rootHash, await resolveMeta(ctx, client, meta));
    return { ok: true as const, httpStatus: 200, value: { treeHead, publicKey: ctx.auditPublicKey } };
  });
}

export function readTaskAudit(ctx: OnlineCtx, taskRef: string, meta?: AuditMeta): Promise<OnlineResult<TaskAuditBundle>> {
  return withReadTx(ctx.pool, async (client) => {
    if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
    const hashes = await hashesOf(client, ctx.tables.auditLog);
    const rows = await client.query(`SELECT body_json, leaf_hash, key_id, signature FROM ${ctx.tables.auditLog} WHERE task_ref = $1 ORDER BY task_seq ASC`, [taskRef]);
    const entries = rows.rows.map(entryOf);
    const proofs = await Promise.all(entries.map(async (entry) => ({ leafIndex: entry.body.leafIndex, treeSize: hashes.length, path: await buildInclusionProof(hashes, entry.body.leafIndex, hashes.length) })));
    const headMeta = entries[0] ? { origin: entries[0].body.origin, authorityId: entries[0].body.authorityId } : await resolveMeta(ctx, client, meta);
    const treeHead = await signedHead(ctx, client, hashes.length, await merkleRoot(hashes), headMeta);
    return { ok: true as const, httpStatus: 200, value: { entries, proofs, treeHead, publicKey: ctx.auditPublicKey } };
  });
}

export function readReceiptProof(ctx: OnlineCtx, receiptId: string, status: "confirmed" | "aborted"): Promise<OnlineResult<SignedReceiptProof>> {
  return withReadTx(ctx.pool, async (client) => {
    if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
    const row = await one(client, `SELECT body_json, leaf_hash, key_id, signature FROM ${ctx.tables.auditLog} WHERE receipt_id = $1 AND event = $2 ORDER BY leaf_index DESC LIMIT 1`, [receiptId, `reservation.${status}`]);
    if (!row) return onlineFail("NOT_FOUND");
    return proofFor(ctx, client, entryOf(row));
  });
}

export function readLeafProof(ctx: OnlineCtx, actor: OnlineActor, leafIndex: number): Promise<OnlineResult<SignedReceiptProof & { publicKey: JsonWebKey }>> {
  return withReadTx(ctx.pool, async (client) => {
    if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
    const row = await one(client, `SELECT task_ref, body_json, leaf_hash, key_id, signature FROM ${ctx.tables.auditLog} WHERE leaf_index = $1`, [leafIndex]);
    const task = row ? await loadTaskByRef(ctx, client, text(row.task_ref)) : undefined;
    const denied = manageAllowed(actor, task);
    if (denied || !row) return denied ?? onlineFail("NOT_FOUND");
    const proved = await proofFor(ctx, client, entryOf(row));
    if (!proved.ok) return proved;
    return { ok: true as const, httpStatus: 200, value: { ...proved.value, publicKey: ctx.auditPublicKey } };
  });
}

export function readConsistency(ctx: OnlineCtx, fromSize: number, toSize?: number, meta?: AuditMeta): Promise<OnlineResult<ConsistencyBundle>> {
  return withReadTx(ctx.pool, async (client) => {
    if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
    const hashes = await hashesOf(client, ctx.tables.auditLog);
    const second = toSize ?? hashes.length;
    if (!Number.isSafeInteger(fromSize) || fromSize < 0 || !Number.isSafeInteger(second) || second < fromSize || second > hashes.length) return onlineFail("REQUEST_INVALID");
    const slice = hashes.slice(0, second);
    const treeHead = await signedHead(ctx, client, second, await merkleRoot(slice), await resolveMeta(ctx, client, meta));
    const proof = await buildConsistencyProof(slice, fromSize, second);
    return { ok: true as const, httpStatus: 200, value: { from: fromSize, to: second, proof, treeHead, publicKey: ctx.auditPublicKey } };
  });
}

async function proofFor(ctx: OnlineCtx, client: PgClientLike, entry: SignedAuditEntry): Promise<OnlineResult<SignedReceiptProof>> {
  const hashes = await hashesOf(client, ctx.tables.auditLog);
  const path = await buildInclusionProof(hashes, entry.body.leafIndex, hashes.length);
  const treeHead = await signedHead(ctx, client, hashes.length, await merkleRoot(hashes), { origin: entry.body.origin, authorityId: entry.body.authorityId });
  return { ok: true, httpStatus: 200, value: { entry, inclusion: { leafIndex: entry.body.leafIndex, treeSize: hashes.length, path }, treeHead } };
}
