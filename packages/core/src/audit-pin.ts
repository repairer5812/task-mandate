import { EMPTY_TREE_HASH, verifyConsistencyProof } from "./merkle.js";
import { resolveAuditPublicKey, type SignedReceiptProof, type SignedTreeHead, verifyReceiptProof, verifySignedTreeHead } from "./online-audit.js";

/** Client trust anchor for one audit log. `pinnedKeys` are the only keys that may sign heads. */
export interface AuditPinState {
  pinnedKeys: readonly JsonWebKey[];
  lastHead?: SignedTreeHead;
  /** Origin this pin is willing to follow. Recorded from the first accepted head when absent. */
  origin?: string;
  /** Authority this pin is willing to follow. Recorded from the first accepted head when absent. */
  authorityId?: string;
  /** Tree size at which each key stopped signing. A retired key may sign only strictly earlier leaves and heads at or below this size. */
  retiredKeys?: Readonly<Record<string, number>>;
}

export type AuditPinResult = { ok: true; nextPin: AuditPinState } | { ok: false; reason: string };

function reject(reason: string): AuditPinResult {
  return { ok: false, reason };
}

function advance(pin: AuditPinState, head: SignedTreeHead): AuditPinResult {
  const previous = pin.lastHead;
  const keepPrevious = previous !== undefined && previous.treeSize === head.treeSize && previous.rootHash === head.rootHash && previous.at > head.at;
  const nextPin: AuditPinState = { pinnedKeys: [...pin.pinnedKeys], lastHead: keepPrevious ? previous : head, origin: pin.origin ?? head.origin, authorityId: pin.authorityId ?? head.authorityId };
  if (pin.retiredKeys) nextPin.retiredKeys = { ...pin.retiredKeys };
  return { ok: true, nextPin };
}

function pinIdentity(pin: AuditPinState, head: SignedTreeHead): string | undefined {
  if (pin.origin !== undefined && head.origin !== pin.origin) return "origin-mismatch";
  if (pin.authorityId !== undefined && head.authorityId !== pin.authorityId) return "authority-mismatch";
  return undefined;
}

function headRetired(pin: AuditPinState, head: SignedTreeHead): boolean {
  const retiredAt = pin.retiredKeys?.[head.keyId];
  return typeof retiredAt === "number" && head.treeSize > retiredAt;
}

function hasPins(pin: AuditPinState): pin is AuditPinState & { pinnedKeys: readonly JsonWebKey[] } {
  return Array.isArray(pin?.pinnedKeys) && pin.pinnedKeys.length > 0;
}

async function keyIsPinned(keys: readonly JsonWebKey[], keyId: string | undefined): Promise<boolean> {
  if (typeof keyId !== "string" || keyId === "") return false;
  return (await resolveAuditPublicKey(keys, keyId)) !== undefined;
}

async function checkExtension(previous: SignedTreeHead, head: SignedTreeHead, consistencyProof: readonly string[] | undefined): Promise<string | undefined> {
  if (head.origin !== previous.origin) return "origin-mismatch";
  if (head.authorityId !== previous.authorityId) return "authority-mismatch";
  if (head.treeSize < previous.treeSize) return "rollback";
  if (head.treeSize === previous.treeSize) {
    if (head.rootHash !== previous.rootHash || (consistencyProof !== undefined && consistencyProof.length > 0)) return "split-view";
    return undefined;
  }
  if (consistencyProof === undefined) return "missing-consistency-proof";
  const consistent = await verifyConsistencyProof({ firstSize: previous.treeSize, secondSize: head.treeSize, firstRoot: previous.rootHash, secondRoot: head.rootHash, proof: consistencyProof });
  return consistent ? undefined : "invalid-consistency-proof";
}

/** Accept `head` only when it is signed by a pinned key and append-only relative to `pin.lastHead`. */
export async function verifyPinnedTreeHead(pin: AuditPinState, head: SignedTreeHead, consistencyProof?: readonly string[]): Promise<AuditPinResult> {
  if (!hasPins(pin)) return reject("untrusted-key");
  if (!(await keyIsPinned(pin.pinnedKeys, head?.keyId))) return reject("untrusted-key");
  if (!(await verifySignedTreeHead(head, pin.pinnedKeys))) return reject("invalid-signature");
  if (head.treeSize === 0 && head.rootHash !== EMPTY_TREE_HASH) return reject("empty-tree");
  const identity = pinIdentity(pin, head);
  if (identity) return reject(identity);
  if (headRetired(pin, head)) return reject("retired-key");
  if (pin.lastHead) {
    const reason = await checkExtension(pin.lastHead, head, consistencyProof);
    if (reason) return reject(reason);
  }
  return advance(pin, head);
}

/** Accept a receipt when its entry, inclusion, and tree head match the pin, then advance the pin. */
export async function verifyPinnedReceipt(pin: AuditPinState, proof: SignedReceiptProof, consistencyProof?: readonly string[]): Promise<AuditPinResult> {
  if (!hasPins(pin)) return reject("untrusted-key");
  if (!(await keyIsPinned(pin.pinnedKeys, proof?.entry?.keyId)) || !(await keyIsPinned(pin.pinnedKeys, proof?.treeHead?.keyId))) return reject("untrusted-key");
  if (!proof?.entry || !proof.treeHead || !proof.inclusion) return reject("invalid-signature");
  if (!(await verifyReceiptProof(proof, pin.pinnedKeys))) return reject("invalid-signature");
  const retiredAt = pin.retiredKeys?.[proof.entry.keyId];
  if (typeof retiredAt === "number" && proof.entry.body.leafIndex >= retiredAt) return reject("retired-key");
  return verifyPinnedTreeHead(pin, proof.treeHead, consistencyProof);
}
