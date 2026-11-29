import {
  type AuditEntryBody,
  type AuditPinState,
  buildConsistencyProof,
  buildInclusionProof,
  EMPTY_TREE_HASH,
  merkleLeafHash,
  merkleRoot,
  type SignedReceiptProof,
  type SignedTreeHead,
  signAuditEntry,
  signTreeHead,
  taskAuditGenesisHash,
  thumbprint,
  verifyAuditConsistency,
  verifyAuditEntry,
  verifyPinnedReceipt,
  verifyPinnedTreeHead,
  verifyReceiptProof,
  verifySignedTreeHead,
  verifyTaskAuditChain,
} from "@task-mandate/core";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://pilot.example";
const AUTHORITY = "auth-pilot";
const TASK = "task-ref-1";
const EXPECTED = { origin: ORIGIN, authorityId: AUTHORITY, taskRef: TASK };

async function ed25519() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

function body(over: Partial<AuditEntryBody> = {}): AuditEntryBody {
  return { version: 1, leafIndex: 0, taskRef: TASK, taskSeq: 1, prevTaskHash: "", event: "task.registered", origin: ORIGIN, authorityId: AUTHORITY, generation: 1, at: 1_800_000_000, ...over };
}

async function head(size: number, leaves: readonly string[], key: JsonWebKey, over: Partial<Omit<SignedTreeHead, "keyId" | "signature">> = {}) {
  return signTreeHead({ version: 1, origin: ORIGIN, authorityId: AUTHORITY, treeSize: size, rootHash: await merkleRoot(leaves.slice(0, size)), at: 1_800_000_000 + size, ...over }, key);
}

describe("audit keyring rotation", () => {
  it("verifies mixed keys as one JWK, a list, or a thumbprint map, and fails closed otherwise", async () => {
    const [a, b] = [await ed25519(), await ed25519()];
    const [idA, idB] = [await thumbprint(a.pub), await thumbprint(b.pub)];
    const genesis = await taskAuditGenesisHash(ORIGIN, AUTHORITY, TASK);
    const e1 = await signAuditEntry(body({ prevTaskHash: genesis }), a.priv);
    const e2 = await signAuditEntry(body({ leafIndex: 1, taskSeq: 2, prevTaskHash: e1.leafHash, event: "task.revoked", generation: 2, at: 1_800_000_010 }), b.priv);
    const leaves = [e1.leafHash, e2.leafHash];
    const sth1 = await head(1, leaves, a.priv);
    const sth2 = await head(2, leaves, b.priv);
    const proof = await buildConsistencyProof(leaves, 1, 2);
    const receipt: SignedReceiptProof = { entry: e1, inclusion: { leafIndex: 0, treeSize: 2, path: await buildInclusionProof(leaves, 0, 2) }, treeHead: sth2 };
    const list = [null, { kty: "RSA", n: "x" }, a.pub, b.pub] as JsonWebKey[];
    const record = { [idA]: a.pub, [idB]: b.pub };

    expect(await verifyAuditEntry(e1, a.pub)).toBe(true);
    expect(await verifySignedTreeHead(sth1, a.pub)).toBe(true);
    expect(await verifyAuditEntry(e1, list)).toBe(true);
    expect(await verifyAuditEntry(e2, record)).toBe(true);
    expect(await verifyTaskAuditChain([e1, e2], list, EXPECTED)).toBe(true);
    expect(await verifyTaskAuditChain([e1, e2], record, EXPECTED)).toBe(true);
    expect(await verifyTaskAuditChain([e1, e2], a.pub, EXPECTED)).toBe(false);
    expect(await verifyReceiptProof(receipt, list)).toBe(true);
    expect(await verifyReceiptProof(receipt, record)).toBe(true);
    expect(await verifyReceiptProof(receipt, b.pub)).toBe(false);
    expect(await verifyAuditConsistency(sth1, sth2, proof, list)).toBe(true);
    expect(await verifyAuditConsistency(sth1, sth2, proof, record)).toBe(true);
    expect(await verifyAuditConsistency(sth1, sth2, proof, a.pub)).toBe(false);

    const emptyId = { ...e1, keyId: "" };
    expect(await verifyAuditEntry(emptyId, a.pub)).toBe(false);
    expect(await verifyAuditEntry(emptyId, list)).toBe(false);
    expect(await verifyAuditEntry(emptyId, record)).toBe(false);
    expect(await verifySignedTreeHead(sth1, [b.pub])).toBe(false);
    expect(await verifySignedTreeHead(sth1, { [idA]: b.pub })).toBe(false);
    expect(await verifySignedTreeHead(sth1, { [idB]: a.pub })).toBe(false);
    expect(await verifySignedTreeHead({ ...sth1, keyId: "constructor" }, {})).toBe(false);
    const inherited = Object.create({ [sth1.keyId]: a.pub }) as Record<string, JsonWebKey>;
    expect(await verifySignedTreeHead(sth1, inherited)).toBe(false);
    expect(await verifySignedTreeHead(sth1, { [sth1.keyId]: null as unknown as JsonWebKey })).toBe(false);
    expect(await verifySignedTreeHead(sth1, [])).toBe(false);
  });
});

describe("client audit pin", () => {
  async function fixture() {
    const [a, b] = [await ed25519(), await ed25519()];
    const genesis = await taskAuditGenesisHash(ORIGIN, AUTHORITY, TASK);
    const e1 = await signAuditEntry(body({ prevTaskHash: genesis }), a.priv);
    const e2 = await signAuditEntry(body({ leafIndex: 1, taskSeq: 2, prevTaskHash: e1.leafHash, event: "reservation.confirmed", at: 1_800_000_010, receiptId: "rcpt-1", operationId: "op-1", status: "confirmed", contentHash: "hash-1", facility: "room-3", slot: "S1", seats: 1 }), b.priv);
    const leaves = [e1.leafHash, e2.leafHash];
    const sth1 = await head(1, leaves, a.priv);
    const sth2 = await head(2, leaves, b.priv);
    const consistency = await buildConsistencyProof(leaves, 1, 2);
    const receipt: SignedReceiptProof = { entry: e2, inclusion: { leafIndex: 1, treeSize: 2, path: await buildInclusionProof(leaves, 1, 2) }, treeHead: sth2 };
    const pin: AuditPinState = { pinnedKeys: [a.pub, b.pub] };
    return { a, b, e1, leaves, sth1, sth2, consistency, receipt, pin };
  }

  it("rejects an empty pin, an untrusted key, a bad signature, and a non-empty root on an empty tree", async () => {
    const { a, sth1 } = await fixture();
    expect(await verifyPinnedTreeHead({ pinnedKeys: [] }, sth1)).toEqual({ ok: false, reason: "untrusted-key" });
    expect(await verifyPinnedTreeHead({ pinnedKeys: [{ kty: "RSA" } as JsonWebKey] }, sth1)).toEqual({ ok: false, reason: "untrusted-key" });
    expect(await verifyPinnedTreeHead({ pinnedKeys: [a.pub] }, { ...sth1, keyId: "" })).toEqual({ ok: false, reason: "untrusted-key" });
    const flipped = { ...sth1, signature: `${sth1.signature[0] === "A" ? "B" : "A"}${sth1.signature.slice(1)}` };
    expect(await verifyPinnedTreeHead({ pinnedKeys: [a.pub] }, flipped)).toEqual({ ok: false, reason: "invalid-signature" });
    const badEmpty = await signTreeHead({ version: 1, origin: ORIGIN, authorityId: AUTHORITY, treeSize: 0, rootHash: "not-the-empty-root", at: 1 }, a.priv);
    expect(await verifyPinnedTreeHead({ pinnedKeys: [a.pub] }, badEmpty)).toEqual({ ok: false, reason: "empty-tree" });
    const okEmpty = await signTreeHead({ version: 1, origin: ORIGIN, authorityId: AUTHORITY, treeSize: 0, rootHash: EMPTY_TREE_HASH, at: 1 }, a.priv);
    const accepted = await verifyPinnedTreeHead({ pinnedKeys: [a.pub] }, okEmpty);
    expect(accepted.ok).toBe(true);
  });

  it("rejects rollback, split view, identity changes, and a missing or invalid consistency proof", async () => {
    const { a, b, sth1, sth2, consistency, leaves } = await fixture();
    const keys = [a.pub, b.pub];
    const pinned = { pinnedKeys: keys, lastHead: sth2 };
    expect(await verifyPinnedTreeHead(pinned, sth1)).toEqual({ ok: false, reason: "rollback" });
    const otherLeaf = await merkleLeafHash(new TextEncoder().encode("other"));
    const split = await head(2, [leaves[0], otherLeaf], a.priv, { at: 30 });
    expect(await verifyPinnedTreeHead({ pinnedKeys: keys, lastHead: sth2 }, split)).toEqual({ ok: false, reason: "split-view" });
    expect(await verifyPinnedTreeHead({ pinnedKeys: keys, lastHead: sth2 }, sth2, ["extra"])).toEqual({ ok: false, reason: "split-view" });
    expect((await verifyPinnedTreeHead({ pinnedKeys: keys, lastHead: sth2 }, sth2)).ok).toBe(true);
    expect(await verifyPinnedTreeHead({ pinnedKeys: keys, lastHead: sth1 }, sth2)).toEqual({ ok: false, reason: "missing-consistency-proof" });
    expect(await verifyPinnedTreeHead({ pinnedKeys: keys, lastHead: sth1 }, sth2, [])).toEqual({ ok: false, reason: "invalid-consistency-proof" });
    const foreign = await signTreeHead({ version: 1, origin: "https://other.example", authorityId: AUTHORITY, treeSize: 1, rootHash: sth1.rootHash, at: 4 }, a.priv);
    expect(await verifyPinnedTreeHead({ pinnedKeys: keys, lastHead: sth2 }, foreign)).toEqual({ ok: false, reason: "origin-mismatch" });
    const otherAuth = await signTreeHead({ version: 1, origin: ORIGIN, authorityId: "other-auth", treeSize: 2, rootHash: sth2.rootHash, at: 5 }, a.priv);
    expect(await verifyPinnedTreeHead({ pinnedKeys: keys, lastHead: sth1 }, otherAuth, consistency)).toEqual({ ok: false, reason: "authority-mismatch" });
  });

  it("advances an immutable pin for a valid extension and a receipt signed under key rotation", async () => {
    const { a, pin, sth1, sth2, consistency, receipt } = await fixture();
    const first = await verifyPinnedTreeHead(pin, sth1);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.nextPin.pinnedKeys).toEqual(pin.pinnedKeys);
    expect(first.nextPin.pinnedKeys).not.toBe(pin.pinnedKeys);
    expect(first.nextPin.lastHead).toBe(sth1);
    expect(pin.lastHead).toBeUndefined();
    const second = await verifyPinnedTreeHead(first.nextPin, sth2, consistency);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.nextPin.lastHead).toBe(sth2);
    expect(first.nextPin.lastHead).toBe(sth1);
    const empty = await signTreeHead({ version: 1, origin: ORIGIN, authorityId: AUTHORITY, treeSize: 0, rootHash: EMPTY_TREE_HASH, at: 1 }, a.priv);
    expect((await verifyPinnedTreeHead({ pinnedKeys: [a.pub], lastHead: empty }, sth1, [])).ok).toBe(true);
    expect(await verifyPinnedTreeHead({ pinnedKeys: [a.pub], lastHead: empty }, sth1)).toEqual({ ok: false, reason: "missing-consistency-proof" });
    const fromReceipt = await verifyPinnedReceipt({ pinnedKeys: pin.pinnedKeys, lastHead: sth1 }, receipt, consistency);
    expect(fromReceipt.ok).toBe(true);
    if (fromReceipt.ok) expect(fromReceipt.nextPin.lastHead).toBe(receipt.treeHead);
    expect(await verifyPinnedReceipt({ pinnedKeys: pin.pinnedKeys, lastHead: sth1 }, receipt)).toEqual({ ok: false, reason: "missing-consistency-proof" });
    expect(await verifyPinnedReceipt({ pinnedKeys: [a.pub] }, receipt, consistency)).toEqual({ ok: false, reason: "untrusted-key" });
    const badPath = { ...receipt, inclusion: { ...receipt.inclusion, path: [] as string[] } };
    expect(await verifyPinnedReceipt({ pinnedKeys: pin.pinnedKeys }, badPath)).toEqual({ ok: false, reason: "invalid-signature" });
    expect((await verifyPinnedReceipt({ pinnedKeys: pin.pinnedKeys }, receipt)).ok).toBe(true);
  });
});
