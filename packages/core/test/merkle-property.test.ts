import {
  buildConsistencyProof,
  buildInclusionProof,
  EMPTY_TREE_HASH,
  merkleLeafHash,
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
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://court.example";
const AUTHORITY = "demo-civil";
const TASK_REF = "prop-task-ref";
const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

async function ed25519(): Promise<{ priv: JsonWebKey; pub: JsonWebKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

function flipChar(value: string): string {
  const first = value[0];
  return `${first === "A" ? "B" : "A"}${value.slice(1)}`;
}

describe("RFC 9162 Merkle property checks", () => {
  it("merkleRoot and inclusion proofs hold across sizes 0..200 and reject tampering", async () => {
    const leaves = await Promise.all(Array.from({ length: 200 }, (_, index) => merkleLeafHash(utf8(`prop-leaf-${index}`))));
    expect(await merkleRoot([])).toBe(EMPTY_TREE_HASH);
    expect(await merkleRoot([leaves[0]])).toBe(leaves[0]);

    const boundarySizes = [1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65, 127, 128, 129, 199, 200];
    for (const size of boundarySizes) {
      const slice = leaves.slice(0, size);
      const root = await merkleRoot(slice);
      for (const index of [0, Math.floor(size / 2), size - 1]) {
        const path = await buildInclusionProof(slice, index, size);
        expect(path.length).toBeLessThanOrEqual(Math.ceil(Math.log2(Math.max(size, 2))));
        expect(await verifyInclusionProof({ leafHash: slice[index], leafIndex: index, treeSize: size, path, rootHash: root })).toBe(true);
      }
    }

    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 200 }), fc.nat(), async (size, seed) => {
        const slice = leaves.slice(0, size);
        const index = seed % size;
        const root = await merkleRoot(slice);
        const path = await buildInclusionProof(slice, index, size);
        expect(path.length).toBeLessThanOrEqual(Math.ceil(Math.log2(Math.max(size, 2))));
        expect(await verifyInclusionProof({ leafHash: slice[index], leafIndex: index, treeSize: size, path, rootHash: root })).toBe(true);
        const tamperedLeaf = await merkleLeafHash(utf8(`tampered-${size}-${index}`));
        expect(await verifyInclusionProof({ leafHash: tamperedLeaf, leafIndex: index, treeSize: size, path, rootHash: root })).toBe(false);
        expect(await verifyInclusionProof({ leafHash: slice[index], leafIndex: index, treeSize: size, path, rootHash: flipChar(root) })).toBe(false);
        if (path.length > 0) {
          const badPath = [...path];
          badPath[0] = flipChar(badPath[0]);
          expect(await verifyInclusionProof({ leafHash: slice[index], leafIndex: index, treeSize: size, path: badPath, rootHash: root })).toBe(false);
        }
        if (size > 1) {
          expect(await verifyInclusionProof({ leafHash: slice[index], leafIndex: (index + 1) % size, treeSize: size, path, rootHash: root })).toBe(false);
        }
      }),
      { numRuns: 60 },
    );
  }, 30_000);

  it("consistency proofs hold for random pairs 0 <= m <= n <= 200 and detect historical mutation", async () => {
    const leaves = await Promise.all(Array.from({ length: 200 }, (_, index) => merkleLeafHash(utf8(`cons-leaf-${index}`))));
    const roots = await Promise.all(Array.from({ length: 201 }, (_, size) => merkleRoot(leaves.slice(0, size))));

    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 200 }), async (a, b) => {
        const first = Math.min(a, b);
        const second = Math.max(a, b);
        const slice = leaves.slice(0, second);
        const proof = await buildConsistencyProof(slice, first, second);
        expect(proof.length).toBeLessThanOrEqual(second === 0 ? 0 : Math.ceil(Math.log2(Math.max(second, 2))) + 1);
        expect(await verifyConsistencyProof({ firstSize: first, secondSize: second, firstRoot: roots[first], secondRoot: roots[second], proof })).toBe(true);
        if (first > 0 && second > first) {
          expect(await verifyConsistencyProof({ firstSize: first, secondSize: second, firstRoot: flipChar(roots[first]), secondRoot: roots[second], proof })).toBe(false);
          expect(await verifyConsistencyProof({ firstSize: first, secondSize: second, firstRoot: roots[first], secondRoot: flipChar(roots[second]), proof })).toBe(false);
        }
      }),
      { numRuns: 80 },
    );

    const altered = [...leaves.slice(0, 128)];
    altered[42] = await merkleLeafHash(utf8("historical-mutation"));
    const alteredRoot = await merkleRoot(altered);
    const alteredProof = await buildConsistencyProof(altered, 65, 128);
    expect(await verifyConsistencyProof({ firstSize: 65, secondSize: 128, firstRoot: roots[65], secondRoot: alteredRoot, proof: alteredProof })).toBe(false);
  }, 30_000);

  it("detects tampering on signed audit entries, tree heads, receipt proofs, consistency, and task chains", async () => {
    const site = await ed25519();
    const attacker = await ed25519();
    const genesis = await taskAuditGenesisHash(ORIGIN, AUTHORITY, TASK_REF);

    const e1 = await signAuditEntry({ version: 1, leafIndex: 0, taskRef: TASK_REF, taskSeq: 1, prevTaskHash: genesis, event: "reservation.confirmed", origin: ORIGIN, authorityId: AUTHORITY, generation: 1, at: 1_800_000_000, receiptId: "MO-AAA11111", status: "confirmed", facility: "basic-pension" }, site.priv);
    const e2 = await signAuditEntry({ version: 1, leafIndex: 1, taskRef: TASK_REF, taskSeq: 2, prevTaskHash: e1.leafHash, event: "task.revoked", origin: ORIGIN, authorityId: AUTHORITY, generation: 2, at: 1_800_000_010 }, site.priv);

    const leaves = [e1.leafHash, e2.leafHash];
    const sth1 = await signTreeHead({ version: 1, origin: ORIGIN, authorityId: AUTHORITY, treeSize: 1, rootHash: await merkleRoot(leaves.slice(0, 1)), at: 1_800_000_000 }, site.priv);
    const sth2 = await signTreeHead({ version: 1, origin: ORIGIN, authorityId: AUTHORITY, treeSize: 2, rootHash: await merkleRoot(leaves), at: 1_800_000_010 }, site.priv);
    const proof = { entry: e2, inclusion: { leafIndex: 1, treeSize: 2, path: await buildInclusionProof(leaves, 1, 2) }, treeHead: sth2 };
    const cons = await buildConsistencyProof(leaves, 1, 2);

    expect(await verifyAuditEntry(e1, site.pub)).toBe(true);
    expect(await verifySignedTreeHead(sth2, site.pub)).toBe(true);
    expect(await verifyReceiptProof(proof, site.pub)).toBe(true);
    expect(await verifyAuditConsistency(sth1, sth2, cons, site.pub)).toBe(true);
    expect(await verifyTaskAuditChain([e1, e2], site.pub, { origin: ORIGIN, authorityId: AUTHORITY, taskRef: TASK_REF })).toBe(true);

    const mutatedEntry: SignedAuditEntry = { ...e1, body: { ...e1.body, receiptId: "MO-AAA11112" } };
    expect(await verifyAuditEntry(mutatedEntry, site.pub)).toBe(false);
    expect(await verifyAuditEntry({ ...e1, keyId: flipChar(e1.keyId) }, site.pub)).toBe(false);
    expect(await verifyAuditEntry({ ...e1, signature: flipChar(e1.signature) }, site.pub)).toBe(false);
    expect(await verifySignedTreeHead({ ...sth2, rootHash: flipChar(sth2.rootHash) }, site.pub)).toBe(false);
    expect(await verifySignedTreeHead(sth2, attacker.pub)).toBe(false);
    expect(await verifyReceiptProof({ ...proof, entry: { ...e2, body: { ...e2.body, at: e2.body.at + 1 } } }, site.pub)).toBe(false);
    expect(await verifyReceiptProof({ ...proof, inclusion: { ...proof.inclusion, leafIndex: 0 } }, site.pub)).toBe(false);
    expect(await verifyReceiptProof({ ...proof, inclusion: { ...proof.inclusion, treeSize: 3 } }, site.pub)).toBe(false);
    expect(await verifyAuditConsistency(sth1, { ...sth2, origin: "https://evil.example" }, cons, site.pub)).toBe(false);
    expect(await verifyAuditConsistency(sth1, sth2, cons, attacker.pub)).toBe(false);
    expect(await verifyTaskAuditChain([e2], site.pub, { origin: ORIGIN, authorityId: AUTHORITY, taskRef: TASK_REF })).toBe(false);
    expect(await verifyTaskAuditChain([e1, e2], site.pub, { origin: ORIGIN, authorityId: AUTHORITY, taskRef: "wrong-task" })).toBe(false);
  });
});
