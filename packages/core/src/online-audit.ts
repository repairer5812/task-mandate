import { uint8ArrayToBase64Url } from "@sd-jwt/core";
import { importPrivateKey, importPublicKey, thumbprint } from "./jwk.js";
import { merkleLeafHash, verifyConsistencyProof, verifyInclusionProof } from "./merkle.js";
import { canonicalJson, sha256Url } from "./online-canon.js";
import { ED25519, verifyEd25519 } from "./util.js";

export const AUDIT_LEAF_DOMAIN = "task-mandate-audit-v1\n";
export const AUDIT_ENTRY_SIG_DOMAIN = "task-mandate-audit-entry-sig-v1\n";
export const AUDIT_STH_SIG_DOMAIN = "task-mandate-audit-sth-sig-v1\n";
export const AUDIT_TASK_GENESIS_DOMAIN = "task-mandate-audit-task-genesis-v1\n";

/** One Ed25519 JWK, a rotation list, or a map whose keys are JWK thumbprints. */
export type AuditPublicKeyInput = JsonWebKey | readonly JsonWebKey[] | Readonly<Record<string, JsonWebKey>>;

export type AuditEventKind = "task.registered" | "reservation.confirmed" | "reservation.aborted" | "task.revoked";

/** Canonical audit event stored as a Merkle leaf and linked into the task chain. */
export interface AuditEntryBody {
  version: 1;
  leafIndex: number;
  taskRef: string;
  taskSeq: number;
  prevTaskHash: string;
  event: AuditEventKind;
  origin: string;
  authorityId: string;
  generation: number;
  at: number;
  receiptId?: string;
  operationId?: string;
  status?: "confirmed" | "aborted";
  contentHash?: string;
  facility?: string;
  slot?: string;
  seats?: number;
}

export interface SignedAuditEntry {
  body: AuditEntryBody;
  leafHash: string;
  keyId: string;
  signature: string;
}

export interface SignedTreeHead {
  version: 1;
  origin: string;
  authorityId: string;
  treeSize: number;
  rootHash: string;
  at: number;
  keyId: string;
  signature: string;
}

export interface AuditInclusionProof {
  leafIndex: number;
  treeSize: number;
  path: readonly string[];
}

export interface SignedReceiptProof {
  entry: SignedAuditEntry;
  inclusion: AuditInclusionProof;
  treeHead: SignedTreeHead;
}

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

async function signString(input: string, privateKeyJwk: JsonWebKey): Promise<string> {
  const key = await importPrivateKey(privateKeyJwk);
  const bytes = utf8(input);
  const sig = await crypto.subtle.sign(ED25519, key, Uint8Array.from(bytes));
  return uint8ArrayToBase64Url(new Uint8Array(sig));
}

async function verifySignature(input: string, signature: string, keyId: string, publicKeyJwk: JsonWebKey): Promise<boolean> {
  try {
    if (keyId !== (await thumbprint(publicKeyJwk))) return false;
    const key = await importPublicKey(publicKeyJwk);
    return await verifyEd25519(key)(input, signature);
  } catch {
    return false;
  }
}

function isSingleAuditKey(input: AuditPublicKeyInput): input is JsonWebKey {
  return typeof input === "object" && input !== null && !Array.isArray(input) && typeof (input as JsonWebKey).kty === "string";
}

async function thumbprintOrUndefined(jwk: JsonWebKey): Promise<string | undefined> {
  try {
    return await thumbprint(jwk);
  } catch {
    return undefined;
  }
}

/** Key whose thumbprint equals `keyId`. Malformed material is skipped. An unknown id returns undefined. */
export async function resolveAuditPublicKey(input: AuditPublicKeyInput, keyId: string): Promise<JsonWebKey | undefined> {
  if (typeof keyId !== "string" || keyId === "") return undefined;
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if ((await thumbprintOrUndefined(item)) === keyId) return item;
    }
    return undefined;
  }
  if (typeof input !== "object" || input === null) return undefined;
  if (typeof (input as JsonWebKey).kty === "string") {
    const jwk = input as JsonWebKey;
    return (await thumbprintOrUndefined(jwk)) === keyId ? jwk : undefined;
  }
  const record = input as Readonly<Record<string, JsonWebKey>>;
  if (!Object.hasOwn(record, keyId)) return undefined;
  const selected = record[keyId];
  if (!selected || typeof selected !== "object" || Array.isArray(selected)) return undefined;
  return (await thumbprintOrUndefined(selected)) === keyId ? selected : undefined;
}

async function verifyWithAuditKey(message: string, signature: string, keyId: string, publicKeyJwk: AuditPublicKeyInput): Promise<boolean> {
  if (isSingleAuditKey(publicKeyJwk)) return verifySignature(message, signature, keyId, publicKeyJwk);
  const resolved = await resolveAuditPublicKey(publicKeyJwk, keyId);
  if (!resolved) return false;
  return verifySignature(message, signature, keyId, resolved);
}

/** Domain-separated genesis hash input for the first audit entry of `taskRef`. */
export function taskAuditGenesisInput(origin: string, authorityId: string, taskRef: string): string {
  return `${AUDIT_TASK_GENESIS_DOMAIN}${canonicalJson({ authorityId, origin, taskRef })}`;
}

/** Canonical preimage hashed with leaf prefix 0x00 to form `leafHash`. */
export function auditEntryPreimage(body: AuditEntryBody): string {
  return `${AUDIT_LEAF_DOMAIN}${canonicalJson(body)}`;
}

/** Domain-separated message signed by the site Ed25519 key for an entry. */
export function auditEntrySignInput(leafHash: string): string {
  return `${AUDIT_ENTRY_SIG_DOMAIN}${leafHash}`;
}

/** Domain-separated message signed by the site Ed25519 key for a tree head. */
export function auditSthSignInput(head: Pick<SignedTreeHead, "version" | "origin" | "authorityId" | "treeSize" | "rootHash" | "at">): string {
  return `${AUDIT_STH_SIG_DOMAIN}${canonicalJson({ at: head.at, authorityId: head.authorityId, origin: head.origin, rootHash: head.rootHash, treeSize: head.treeSize, version: head.version })}`;
}

/** SHA-256 genesis hash anchoring `taskSeq = 1` for a task. */
export function taskAuditGenesisHash(origin: string, authorityId: string, taskRef: string): Promise<string> {
  return sha256Url(taskAuditGenesisInput(origin, authorityId, taskRef));
}

/** Compute `leafHash` and Ed25519-sign an audit entry using WebCrypto. */
export async function signAuditEntry(body: AuditEntryBody, privateKeyJwk: JsonWebKey): Promise<SignedAuditEntry> {
  const leafHash = await merkleLeafHash(utf8(auditEntryPreimage(body)));
  const [keyId, signature] = await Promise.all([thumbprint(privateKeyJwk), signString(auditEntrySignInput(leafHash), privateKeyJwk)]);
  return { body, leafHash, keyId, signature };
}

/** Ed25519-sign a Merkle tree head using WebCrypto. */
export async function signTreeHead(head: Omit<SignedTreeHead, "keyId" | "signature">, privateKeyJwk: JsonWebKey): Promise<SignedTreeHead> {
  const [keyId, signature] = await Promise.all([thumbprint(privateKeyJwk), signString(auditSthSignInput(head), privateKeyJwk)]);
  return { ...head, keyId, signature };
}

/** Verify both the leaf preimage hash and Ed25519 signature of an audit entry. */
export async function verifyAuditEntry(entry: SignedAuditEntry, publicKeyJwk: AuditPublicKeyInput): Promise<boolean> {
  if (entry?.body?.version !== 1) return false;
  if (!Number.isSafeInteger(entry.body.leafIndex) || entry.body.leafIndex < 0) return false;
  if (!Number.isSafeInteger(entry.body.taskSeq) || entry.body.taskSeq < 1) return false;
  const expectedLeaf = await merkleLeafHash(utf8(auditEntryPreimage(entry.body)));
  if (entry.leafHash !== expectedLeaf) return false;
  return verifyWithAuditKey(auditEntrySignInput(expectedLeaf), entry.signature, entry.keyId, publicKeyJwk);
}

/** Verify the Ed25519 signature of a Signed Tree Head. */
export async function verifySignedTreeHead(head: SignedTreeHead, publicKeyJwk: AuditPublicKeyInput): Promise<boolean> {
  if (head?.version !== 1 || !Number.isSafeInteger(head.treeSize) || head.treeSize < 0) return false;
  return verifyWithAuditKey(auditSthSignInput(head), head.signature, head.keyId, publicKeyJwk);
}

/** Verify per-task sequence numbers, previous hashes, and Ed25519 signatures. */
export async function verifyTaskAuditChain(entries: readonly SignedAuditEntry[], publicKeyJwk: AuditPublicKeyInput, expected: { origin: string; authorityId: string; taskRef: string }): Promise<boolean> {
  if (entries.length === 0) return false;
  let prevHash = await taskAuditGenesisHash(expected.origin, expected.authorityId, expected.taskRef);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.body.origin !== expected.origin || entry.body.authorityId !== expected.authorityId || entry.body.taskRef !== expected.taskRef) return false;
    if (entry.body.taskSeq !== index + 1 || entry.body.prevTaskHash !== prevHash) return false;
    if (!(await verifyAuditEntry(entry, publicKeyJwk))) return false;
    prevHash = entry.leafHash;
  }
  return true;
}

/** Verify a signed receipt proof and its O(log N) Merkle inclusion against `treeHead`. */
export async function verifyReceiptProof(proof: SignedReceiptProof, publicKeyJwk: AuditPublicKeyInput): Promise<boolean> {
  if (!(await verifyAuditEntry(proof.entry, publicKeyJwk))) return false;
  if (!(await verifySignedTreeHead(proof.treeHead, publicKeyJwk))) return false;
  if (proof.inclusion.leafIndex !== proof.entry.body.leafIndex || proof.inclusion.treeSize !== proof.treeHead.treeSize) return false;
  if (proof.entry.body.origin !== proof.treeHead.origin || proof.entry.body.authorityId !== proof.treeHead.authorityId) return false;
  return verifyInclusionProof({ leafHash: proof.entry.leafHash, leafIndex: proof.inclusion.leafIndex, treeSize: proof.inclusion.treeSize, path: proof.inclusion.path, rootHash: proof.treeHead.rootHash });
}

/** Verify that `newHead` is an append-only extension of `oldHead`. */
export async function verifyAuditConsistency(oldHead: SignedTreeHead, newHead: SignedTreeHead, proof: readonly string[], publicKeyJwk: AuditPublicKeyInput): Promise<boolean> {
  if (oldHead.origin !== newHead.origin || oldHead.authorityId !== newHead.authorityId) return false;
  if (!(await verifySignedTreeHead(oldHead, publicKeyJwk))) return false;
  if (!(await verifySignedTreeHead(newHead, publicKeyJwk))) return false;
  return verifyConsistencyProof({ firstSize: oldHead.treeSize, secondSize: newHead.treeSize, firstRoot: oldHead.rootHash, secondRoot: newHead.rootHash, proof });
}
