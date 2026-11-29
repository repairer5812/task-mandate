import {
  buildConsistencyProof,
  buildInclusionProof,
  EMPTY_TREE_HASH,
  merkleLeafHash,
  merkleNodeHash,
  merkleRoot,
  type SignedAuditEntry,
  signAuditEntry,
  signTreeHead,
  taskAuditGenesisHash,
  verifyAuditConsistency,
  verifyAuditEntry,
  verifyConsistencyProof,
  verifyInclusionProof,
  verifyReceiptProof,
  verifySignedTreeHead,
  verifyTaskAuditChain,
} from "@task-mandate/core";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://pilot.example";
const AUTHORITY = "auth-pilot";
const TASK_REF = "task-ref-1";
const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

async function ed25519() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

describe("RFC 9162 Merkle proofs", () => {
  it("verifies inclusion proofs across all leaves for sizes 1..17 and large sizes with O(log N) path length", async () => {
    const leaves = await Promise.all(Array.from({ length: 17 }, (_, index) => merkleLeafHash(utf8(`leaf-${index}`))));
    expect(await merkleRoot([])).toBe(EMPTY_TREE_HASH);
    expect(await merkleRoot([leaves[0]])).toBe(leaves[0]);
    for (let size = 1; size <= 17; size += 1) {
      const slice = leaves.slice(0, size);
      const root = await merkleRoot(slice);
      for (let index = 0; index < size; index += 1) {
        const path = await buildInclusionProof(slice, index, size);
        expect(path.length).toBeLessThanOrEqual(Math.ceil(Math.log2(Math.max(size, 2))));
        expect(await verifyInclusionProof({ leafHash: slice[index], leafIndex: index, treeSize: size, path, rootHash: root })).toBe(true);
        const wrongIndex = (index + 1) % size;
        if (size > 1) {
          expect(await verifyInclusionProof({ leafHash: slice[wrongIndex], leafIndex: index, treeSize: size, path, rootHash: root })).toBe(false);
        }
      }
    }

    const large = await Promise.all(Array.from({ length: 100 }, (_, index) => merkleLeafHash(utf8(`big-${index}`))));
    const largeRoot = await merkleRoot(large);
    const largePath = await buildInclusionProof(large, 73);
    expect(largePath.length).toBeLessThanOrEqual(7);
    expect(await verifyInclusionProof({ leafHash: large[73], leafIndex: 73, treeSize: 100, path: largePath, rootHash: largeRoot })).toBe(true);
  });

  it("rejects domain-confusion, swapped siblings, and malformed inclusion proofs", async () => {
    const leaves = await Promise.all(["a", "b", "c", "d"].map((item) => merkleLeafHash(utf8(item))));
    const root = await merkleRoot(leaves);
    const path = await buildInclusionProof(leaves, 1);
    const node01 = await merkleNodeHash(leaves[0], leaves[1]);
    expect(await verifyInclusionProof({ leafHash: node01, leafIndex: 0, treeSize: 4, path: [leaves[2]], rootHash: root })).toBe(false);
    expect(await verifyInclusionProof({ leafHash: leaves[1], leafIndex: 1, treeSize: 4, path: [leaves[2], leaves[0]], rootHash: root })).toBe(false);
    expect(await verifyInclusionProof({ leafHash: leaves[1], leafIndex: 1, treeSize: 4, path: [...path, leaves[0]], rootHash: root })).toBe(false);
    expect(await verifyInclusionProof({ leafHash: leaves[1], leafIndex: 1, treeSize: 4, path: path.slice(0, 1), rootHash: root })).toBe(false);
  });

  it("verifies append-only consistency proofs for all pairs 0 <= m <= n <= 17 and detects historical mutation", async () => {
    const leaves = await Promise.all(Array.from({ length: 17 }, (_, index) => merkleLeafHash(utf8(`c-${index}`))));
    for (let second = 0; second <= 17; second += 1) {
      const rightSlice = leaves.slice(0, second);
      const secondRoot = await merkleRoot(rightSlice);
      for (let first = 0; first <= second; first += 1) {
        const firstRoot = await merkleRoot(leaves.slice(0, first));
        const proof = await buildConsistencyProof(rightSlice, first, second);
        expect(proof.length).toBeLessThanOrEqual(second === 0 ? 0 : Math.ceil(Math.log2(Math.max(second, 2))) + 1);
        expect(await verifyConsistencyProof({ firstSize: first, secondSize: second, firstRoot, secondRoot, proof })).toBe(true);
      }
    }
    const root5 = await merkleRoot(leaves.slice(0, 5));
    const altered = [...leaves.slice(0, 12)];
    altered[2] = await merkleLeafHash(utf8("tampered-old-leaf"));
    const root12Altered = await merkleRoot(altered);
    const proofAltered = await buildConsistencyProof(altered, 5, 12);
    expect(await verifyConsistencyProof({ firstSize: 5, secondSize: 12, firstRoot: root5, secondRoot: root12Altered, proof: proofAltered })).toBe(false);
  });
});

describe("signed audit chain and receipt proof", () => {
  it("verifies signed task chain, receipt inclusion proof, and tree head consistency, and detects all mutations", async () => {
    const siteKey = await ed25519();
    const attackerKey = await ed25519();
    const genesis = await taskAuditGenesisHash(ORIGIN, AUTHORITY, TASK_REF);

    const e1 = await signAuditEntry({ version: 1, leafIndex: 0, taskRef: TASK_REF, taskSeq: 1, prevTaskHash: genesis, event: "task.registered", origin: ORIGIN, authorityId: AUTHORITY, generation: 1, at: 1_800_000_000 }, siteKey.priv);
    const e2 = await signAuditEntry(
      {
        version: 1,
        leafIndex: 1,
        taskRef: TASK_REF,
        taskSeq: 2,
        prevTaskHash: e1.leafHash,
        event: "reservation.confirmed",
        origin: ORIGIN,
        authorityId: AUTHORITY,
        generation: 1,
        at: 1_800_000_010,
        receiptId: "rcpt-1",
        operationId: "op-1",
        status: "confirmed",
        contentHash: "hash-1",
        facility: "room-3",
        slot: "S1",
        seats: 1,
      },
      siteKey.priv,
    );
    const e3 = await signAuditEntry({ version: 1, leafIndex: 2, taskRef: TASK_REF, taskSeq: 3, prevTaskHash: e2.leafHash, event: "task.revoked", origin: ORIGIN, authorityId: AUTHORITY, generation: 2, at: 1_800_000_020 }, siteKey.priv);

    const leaves = [e1.leafHash, e2.leafHash, e3.leafHash];
    const sth1 = await signTreeHead({ version: 1, origin: ORIGIN, authorityId: AUTHORITY, treeSize: 2, rootHash: await merkleRoot(leaves.slice(0, 2)), at: 1_800_000_010 }, siteKey.priv);
    const sth2 = await signTreeHead({ version: 1, origin: ORIGIN, authorityId: AUTHORITY, treeSize: 3, rootHash: await merkleRoot(leaves), at: 1_800_000_020 }, siteKey.priv);
    const proof2 = { entry: e2, inclusion: { leafIndex: 1, treeSize: 3, path: await buildInclusionProof(leaves, 1, 3) }, treeHead: sth2 };

    expect(await verifySignedTreeHead(sth2, siteKey.pub)).toBe(true);
    expect(await verifyTaskAuditChain([e1, e2, e3], siteKey.pub, { origin: ORIGIN, authorityId: AUTHORITY, taskRef: TASK_REF })).toBe(true);
    expect(await verifyReceiptProof(proof2, siteKey.pub)).toBe(true);
    expect(await verifyAuditConsistency(sth1, sth2, await buildConsistencyProof(leaves, 2, 3), siteKey.pub)).toBe(true);

    const mutatedBody: SignedAuditEntry = { ...e2, body: { ...e2.body, seats: 2 } };
    expect(await verifyAuditEntry(mutatedBody, siteKey.pub)).toBe(false);
    expect(await verifyReceiptProof({ ...proof2, entry: mutatedBody }, siteKey.pub)).toBe(false);
    expect(await verifyAuditEntry(e2, attackerKey.pub)).toBe(false);
    expect(await verifySignedTreeHead(sth2, attackerKey.pub)).toBe(false);
    expect(await verifyTaskAuditChain([e1, e3], siteKey.pub, { origin: ORIGIN, authorityId: AUTHORITY, taskRef: TASK_REF })).toBe(false);
    expect(await verifyReceiptProof({ ...proof2, treeHead: { ...sth2, treeSize: 4 } }, siteKey.pub)).toBe(false);
  });
});
