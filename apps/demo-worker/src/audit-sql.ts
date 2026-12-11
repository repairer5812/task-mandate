import { type AuditEntryBody, buildConsistencyProof, buildInclusionProof, merkleRoot, normalizePublicJwk, type SignedAuditEntry, signAuditEntry, signTreeHead, taskAuditGenesisHash, thumbprint } from "@task-mandate/core";
import { normalizePrivateJwk } from "@task-mandate/core/internal";
import { CIVIL_AUTHORITY_ID, type CivilAppliedResult, type CivilAuditConsistency, type CivilAuditHead, type CivilAuditProof, type CivilRevokedResult } from "@task-mandate/demo-site";
import { num, one, type Sql } from "./sql-helpers";

const AUDIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS civil_audit_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key_id TEXT NOT NULL,
  public_jwk TEXT NOT NULL,
  private_jwk TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS civil_revocations (
  task_ref TEXT PRIMARY KEY,
  revoked_at INTEGER NOT NULL,
  leaf_index INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS civil_audit_log (
  leaf_index INTEGER PRIMARY KEY,
  task_ref TEXT NOT NULL,
  task_seq INTEGER NOT NULL,
  leaf_hash TEXT NOT NULL,
  entry_json TEXT NOT NULL,
  UNIQUE(task_ref, task_seq)
);
CREATE TABLE IF NOT EXISTS civil_audit_root (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tree_size INTEGER NOT NULL,
  root_hash TEXT NOT NULL
);
`;

interface AuditKey {
  keyId: string;
  priv: JsonWebKey;
  pub: JsonWebKey;
}

export function ensureAuditSchema(sql: Sql): void {
  sql.exec(AUDIT_SCHEMA);
}

export function clearAuditTables(sql: Sql): void {
  sql.exec("DELETE FROM civil_revocations");
  sql.exec("DELETE FROM civil_audit_log");
  sql.exec("DELETE FROM civil_audit_key");
  sql.exec("DELETE FROM civil_audit_root");
}

export function isCivilRevoked(sql: Sql, taskRef: string): boolean {
  return one(sql, "SELECT task_ref FROM civil_revocations WHERE task_ref = ?", taskRef) !== undefined;
}

// leaf_index is 0..n-1 with no gaps, so the largest index gives the size with one row read. COUNT(*) reads every row.
function leafCount(sql: Sql): number {
  const top = one(sql, "SELECT MAX(leaf_index) AS m FROM civil_audit_log")?.m;
  return top === null || top === undefined ? 0 : num(top) + 1;
}

// The root only changes when a leaf is added. Keep it per size so a head poll does not hash the whole log again.
function saveRoot(sql: Sql, size: number, root: string): void {
  sql.exec("INSERT INTO civil_audit_root (id, tree_size, root_hash) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET tree_size = excluded.tree_size, root_hash = excluded.root_hash", size, root);
}

async function rootAt(sql: Sql, size: number): Promise<string> {
  const row = one(sql, "SELECT tree_size, root_hash FROM civil_audit_root WHERE id = 1");
  if (row && num(row.tree_size) === size) return String(row.root_hash);
  const root = await merkleRoot(leafHashes(sql, size));
  saveRoot(sql, size, root);
  return root;
}

function leafHashes(sql: Sql, size: number): string[] {
  return sql
    .exec("SELECT leaf_hash FROM civil_audit_log ORDER BY leaf_index ASC LIMIT ?", size)
    .toArray()
    .map((row) => String(row.leaf_hash));
}

function chainTip(sql: Sql, taskRef: string): { seq: number; prevHash: string } | undefined {
  const row = one(sql, "SELECT task_seq, leaf_hash FROM civil_audit_log WHERE task_ref = ? ORDER BY task_seq DESC LIMIT 1", taskRef);
  if (!row) return undefined;
  return { seq: num(row.task_seq), prevHash: String(row.leaf_hash) };
}

async function ensureAuditKey(sql: Sql): Promise<AuditKey> {
  const row = one(sql, "SELECT key_id, public_jwk, private_jwk FROM civil_audit_key WHERE id = 1");
  if (row) return { keyId: String(row.key_id), pub: JSON.parse(String(row.public_jwk)) as JsonWebKey, priv: JSON.parse(String(row.private_jwk)) as JsonWebKey };
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const [privRaw, pubRaw] = await Promise.all([crypto.subtle.exportKey("jwk", pair.privateKey), crypto.subtle.exportKey("jwk", pair.publicKey)]);
  const priv = normalizePrivateJwk(privRaw);
  const pub = normalizePublicJwk(pubRaw);
  const keyId = await thumbprint(pub);
  sql.exec("INSERT INTO civil_audit_key (id, key_id, public_jwk, private_jwk) VALUES (1, ?, ?, ?)", keyId, JSON.stringify(pub), JSON.stringify(priv));
  return { keyId, priv, pub };
}

async function prove(sql: Sql, origin: string, entry: SignedAuditEntry, atSec: number, key: AuditKey): Promise<CivilAuditProof> {
  const leaves = leafHashes(sql, leafCount(sql));
  const treeSize = leaves.length;
  const [rootHash, path] = await Promise.all([merkleRoot(leaves), buildInclusionProof(leaves, entry.body.leafIndex, treeSize)]);
  saveRoot(sql, treeSize, rootHash);
  const treeHead = await signTreeHead({ version: 1, origin, authorityId: CIVIL_AUTHORITY_ID, treeSize, rootHash, at: atSec }, key.priv);
  return { entry, inclusion: { leafIndex: entry.body.leafIndex, treeSize, path }, treeHead, publicKey: key.pub };
}

async function entryBody(sql: Sql, origin: string, taskRef: string, atSec: number, event: "reservation.confirmed" | "task.revoked", extra: Pick<AuditEntryBody, "receiptId" | "status" | "facility">): Promise<AuditEntryBody> {
  const current = chainTip(sql, taskRef);
  return { version: 1, leafIndex: leafCount(sql), taskRef, taskSeq: (current?.seq ?? 0) + 1, prevTaskHash: current?.prevHash ?? (await taskAuditGenesisHash(origin, CIVIL_AUTHORITY_ID, taskRef)), event, origin, authorityId: CIVIL_AUTHORITY_ID, generation: event === "task.revoked" ? 2 : 1, at: atSec, ...extra };
}

async function append(sql: Sql, origin: string, body: AuditEntryBody, atSec: number, markRevoked: boolean): Promise<CivilAuditProof> {
  const key = await ensureAuditKey(sql);
  const entry = await signAuditEntry(body, key.priv);
  sql.exec("INSERT INTO civil_audit_log (leaf_index, task_ref, task_seq, leaf_hash, entry_json) VALUES (?, ?, ?, ?, ?)", body.leafIndex, body.taskRef, body.taskSeq, entry.leafHash, JSON.stringify(entry));
  if (markRevoked) sql.exec("INSERT INTO civil_revocations (task_ref, revoked_at, leaf_index) VALUES (?, ?, ?)", body.taskRef, atSec, body.leafIndex);
  return prove(sql, origin, entry, atSec, key);
}

export async function recordCivilApplied(sql: Sql, origin: string, input: { taskRef: string; receiptNo: string; service: string; atSec: number }): Promise<CivilAppliedResult> {
  if (isCivilRevoked(sql, input.taskRef)) return { ok: false, code: "REVOKED" };
  const audit = await append(sql, origin, await entryBody(sql, origin, input.taskRef, input.atSec, "reservation.confirmed", { receiptId: input.receiptNo, status: "confirmed", facility: input.service }), input.atSec, false);
  return { ok: true, audit };
}

export async function revokeCivilTask(sql: Sql, origin: string, input: { taskRef: string; atSec: number }): Promise<CivilRevokedResult> {
  const existing = one(sql, "SELECT leaf_index FROM civil_revocations WHERE task_ref = ?", input.taskRef);
  if (existing) {
    const row = one(sql, "SELECT entry_json FROM civil_audit_log WHERE leaf_index = ?", num(existing.leaf_index));
    if (!row) throw new Error("revocation leaf missing");
    const entry = JSON.parse(String(row.entry_json)) as SignedAuditEntry;
    return { alreadyRevoked: true, audit: await prove(sql, origin, entry, input.atSec, await ensureAuditKey(sql)) };
  }
  const audit = await append(sql, origin, await entryBody(sql, origin, input.taskRef, input.atSec, "task.revoked", {}), input.atSec, true);
  return { alreadyRevoked: false, audit };
}

export async function readCivilAuditHead(sql: Sql, origin: string, atSec: number): Promise<CivilAuditHead> {
  const key = await ensureAuditKey(sql);
  const treeSize = leafCount(sql);
  const treeHead = await signTreeHead({ version: 1, origin, authorityId: CIVIL_AUTHORITY_ID, treeSize, rootHash: await rootAt(sql, treeSize), at: atSec }, key.priv);
  return { treeHead, publicKey: key.pub };
}

export async function readCivilAuditConsistency(sql: Sql, origin: string, from: number, to: number | undefined, atSec: number): Promise<CivilAuditConsistency | undefined> {
  if (!Number.isSafeInteger(from) || from < 0) return undefined;
  const size = leafCount(sql);
  const resolvedTo = to ?? size;
  if (!Number.isSafeInteger(resolvedTo) || resolvedTo < from || resolvedTo > size) return undefined;
  const leaves = leafHashes(sql, resolvedTo);
  const key = await ensureAuditKey(sql);
  const [rootHash, proof] = await Promise.all([merkleRoot(leaves), buildConsistencyProof(leaves, from, resolvedTo)]);
  const treeHead = await signTreeHead({ version: 1, origin, authorityId: CIVIL_AUTHORITY_ID, treeSize: resolvedTo, rootHash, at: atSec }, key.priv);
  return { from, to: resolvedTo, proof, treeHead, publicKey: key.pub };
}
