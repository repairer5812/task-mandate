// Regression tests for the 2026-12-11 pilot review, core side: empty audit chain, pin origin, retired audit keys, numeric bounds.
// docs/features/0.4.0-security.md conditions 22, 24, and 26. Each case except the last describe reproduced a weakness in 0.3.0.
import { createHash } from "node:crypto";
import {
  type AuditEntryBody,
  type AuditPinState,
  buildConsistencyProof,
  buildInclusionProof,
  EMPTY_TREE_HASH,
  merkleLeafHash,
  merkleRoot,
  ONLINE_TASK,
  openOnlineMandate,
  parseReservationBody,
  type SignedAuditEntry,
  type SignedTreeHead,
  signAuditEntry,
  signTreeHead,
  taskAuditGenesisHash,
  thumbprint,
  verifyConsistencyProof,
  verifyInclusionProof,
  verifyPinnedReceipt,
  verifyPinnedTreeHead,
  verifyTaskAuditChain,
} from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { CONSTRAINTS, createWorld } from "../../../apps/pilot-site/test/fixture.js";

const ORIGIN = "https://pilot.example";
const AUTHORITY = "auth-pilot";
const TASK = "task-ref-1";
const T0 = 1_800_000_000;

async function ed25519() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

function body(over: Partial<AuditEntryBody> = {}): AuditEntryBody {
  return { version: 1, leafIndex: 0, taskRef: TASK, taskSeq: 1, prevTaskHash: "", event: "task.registered", origin: ORIGIN, authorityId: AUTHORITY, generation: 1, at: T0, ...over };
}

function head(treeSize: number, rootHash: string, key: JsonWebKey, over: Partial<Omit<SignedTreeHead, "keyId" | "signature">> = {}): Promise<SignedTreeHead> {
  return signTreeHead({ version: 1, origin: ORIGIN, authorityId: AUTHORITY, treeSize, rootHash, at: T0 + treeSize, ...over }, key);
}

/** 0.3.0 `AuditPinState` has `pinnedKeys` and `lastHead` only. The cast keeps this file compiling before the new fields exist. */
function pin(state: { pinnedKeys: readonly JsonWebKey[]; lastHead?: SignedTreeHead; origin?: string; authorityId?: string; retiredKeys?: Record<string, number> }): AuditPinState {
  return state as unknown as AuditPinState;
}

function fields(state: AuditPinState): { origin?: string; authorityId?: string; retiredKeys?: Record<string, number>; lastHead?: SignedTreeHead } {
  return state as unknown as { origin?: string; authorityId?: string; retiredKeys?: Record<string, number>; lastHead?: SignedTreeHead };
}

describe("empty audit chain (condition 22)", () => {
  it("is not a verified chain", async () => {
    const key = await ed25519();
    const expected = { origin: ORIGIN, authorityId: AUTHORITY, taskRef: TASK };
    const first = await signAuditEntry(body({ prevTaskHash: await taskAuditGenesisHash(ORIGIN, AUTHORITY, TASK) }), key.priv);
    expect(await verifyTaskAuditChain([first], key.pub, expected)).toBe(true);
    expect(await verifyTaskAuditChain([], key.pub, expected)).toBe(false);
  });
});

describe("audit pin remembers its log (condition 26)", () => {
  it("refuses a first head for another origin or authority when the pin names them", async () => {
    const key = await ed25519();
    const leaf = await merkleLeafHash(new TextEncoder().encode("leaf"));
    const expected = { pinnedKeys: [key.pub], origin: ORIGIN, authorityId: AUTHORITY };
    expect(await verifyPinnedTreeHead(pin(expected), await head(1, leaf, key.priv, { origin: "https://other-site.example" }))).toEqual({ ok: false, reason: "origin-mismatch" });
    expect(await verifyPinnedTreeHead(pin(expected), await head(1, leaf, key.priv, { authorityId: "other-authority" }))).toEqual({ ok: false, reason: "authority-mismatch" });
    const good = await verifyPinnedTreeHead(pin(expected), await head(1, leaf, key.priv));
    expect(good.ok).toBe(true);
    if (good.ok) expect(fields(good.nextPin)).toMatchObject({ origin: ORIGIN, authorityId: AUTHORITY });
  });

  it("records the origin and authority of the first accepted head", async () => {
    const key = await ed25519();
    const leaf = await merkleLeafHash(new TextEncoder().encode("leaf"));
    const first = await verifyPinnedTreeHead(pin({ pinnedKeys: [key.pub] }), await head(1, leaf, key.priv));
    expect(first.ok).toBe(true);
    if (first.ok) expect(fields(first.nextPin)).toMatchObject({ origin: ORIGIN, authorityId: AUTHORITY });
  });

  it("does not move lastHead back to an earlier-dated head of the same size", async () => {
    const key = await ed25519();
    const leaf = await merkleLeafHash(new TextEncoder().encode("leaf"));
    const newer = await head(1, leaf, key.priv, { at: T0 + 200 });
    const older = await head(1, leaf, key.priv, { at: T0 + 100 });
    const pinned = await verifyPinnedTreeHead(pin({ pinnedKeys: [key.pub] }), newer);
    if (!pinned.ok) throw new Error(pinned.reason);
    const replay = await verifyPinnedTreeHead(pinned.nextPin, older);
    const kept = replay.ok ? fields(replay.nextPin).lastHead?.at : fields(pinned.nextPin).lastHead?.at;
    expect(kept).toBe(T0 + 200);
  });
});

describe("retired audit key in a pin (condition 24)", () => {
  it("accepts what the key signed before its rotation point and refuses what it signed after", async () => {
    const [oldKey, newKey] = [await ed25519(), await ed25519()];
    const oldId = await thumbprint(oldKey.pub);
    // Leaves 0 and 1 are from before the rotation at tree size 2. Leaf 2 carries the old key after it.
    const entries: SignedAuditEntry[] = [];
    let prev = await taskAuditGenesisHash(ORIGIN, AUTHORITY, TASK);
    for (let index = 0; index < 3; index += 1) {
      const entry = await signAuditEntry(body({ leafIndex: index, taskSeq: index + 1, prevTaskHash: prev, event: index === 0 ? "task.registered" : "reservation.confirmed", at: T0 + index }), oldKey.priv);
      entries.push(entry);
      prev = entry.leafHash;
    }
    const leaves = entries.map((entry) => entry.leafHash);
    const afterByNewKey = await signAuditEntry(entries[2].body, newKey.priv);
    const root2 = await merkleRoot(leaves.slice(0, 2));
    const root3 = await merkleRoot(leaves);
    const current = await head(3, root3, newKey.priv);
    const proofFor = async (entry: SignedAuditEntry, treeHead: SignedTreeHead) => ({ entry, inclusion: { leafIndex: entry.body.leafIndex, treeSize: 3, path: await buildInclusionProof(leaves, entry.body.leafIndex, 3) }, treeHead });
    const state = { pinnedKeys: [oldKey.pub, newKey.pub], retiredKeys: { [oldId]: 2 }, origin: ORIGIN, authorityId: AUTHORITY };

    // History stays verifiable.
    const before = await verifyPinnedReceipt(pin(state), await proofFor(entries[1], current));
    expect(before.ok).toBe(true);
    expect((await verifyPinnedTreeHead(pin(state), await head(2, root2, oldKey.priv))).ok).toBe(true);
    expect((await verifyPinnedReceipt(pin(state), await proofFor(afterByNewKey, current))).ok).toBe(true);

    // The old key is not accepted at or past the rotation point, for an entry or for a head.
    expect((await verifyPinnedReceipt(pin(state), await proofFor(entries[2], current))).ok).toBe(false);
    expect((await verifyPinnedTreeHead(pin(state), await head(3, root3, oldKey.priv))).ok).toBe(false);
    const extended = await verifyPinnedTreeHead(pin({ ...state, lastHead: await head(2, root2, newKey.priv) }), await head(3, root3, oldKey.priv), await buildConsistencyProof(leaves, 2, 3));
    expect(extended.ok).toBe(false);

    // The next pin keeps the rotation points, so a later call applies them too.
    if (before.ok) expect(fields(before.nextPin).retiredKeys).toEqual({ [oldId]: 2 });
  });
});

describe("numeric bounds in the pilot claims and body (condition 26)", () => {
  it("opens maxActions and seats up to 1,000,000 and refuses larger or unsafe integers", async () => {
    const world = await createWorld();
    try {
      const seatsTask = (seats: number) => ({ type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats } });
      const edge = await openOnlineMandate(await world.issue({ limits: { maxActions: 1_000_000 }, task: seatsTask(1_000_000) }), [...CONSTRAINTS]);
      expect(edge.ok).toBe(true);
      for (const value of [1_000_001, 2 ** 31, 2 ** 53 + 2, 1e300]) {
        const actions = await openOnlineMandate(await world.issue({ limits: { maxActions: value } }), [...CONSTRAINTS]);
        expect(actions.ok ? "ok" : actions.code, `maxActions ${value}`).toBe("MANDATE_MALFORMED");
        const seats = await openOnlineMandate(await world.issue({ task: seatsTask(value) }), [...CONSTRAINTS]);
        expect(seats.ok ? "ok" : seats.code, `seats ${value}`).toBe("MANDATE_MALFORMED");
      }
    } finally {
      world.close();
    }
  });

  it("refuses a reservation body whose seat count is above 1,000,000 or not a safe integer", () => {
    const parse = (seats: string) => parseReservationBody(new TextEncoder().encode(`{"facility":"room-3","slot":"S1","seats":${seats},"operationId":"op-1"}`));
    expect(parse("1000000")).toMatchObject({ ok: true, body: { seats: 1_000_000 } });
    for (const seats of ["1000001", "2147483648", "9007199254740994", "1e300"]) expect(parse(seats), seats).toEqual({ ok: false, code: "REQUEST_INVALID" });
  });
});

// Independent RFC 9162 reference (section 2.1), written from the definitions with node:crypto.
const sha = (...parts: Buffer[]) => createHash("sha256").update(Buffer.concat(parts)).digest();
function split(size: number): number {
  let k = 1;
  while (k * 2 < size) k *= 2;
  return k;
}
function mth(leaves: Buffer[]): Buffer {
  if (leaves.length === 0) return sha();
  if (leaves.length === 1) return sha(Buffer.from([0]), leaves[0]);
  const k = split(leaves.length);
  return sha(Buffer.from([1]), mth(leaves.slice(0, k)), mth(leaves.slice(k)));
}
function path(m: number, leaves: Buffer[]): Buffer[] {
  if (leaves.length === 1) return [];
  const k = split(leaves.length);
  return m < k ? [...path(m, leaves.slice(0, k)), mth(leaves.slice(k))] : [...path(m - k, leaves.slice(k)), mth(leaves.slice(0, k))];
}
function subproof(m: number, leaves: Buffer[], known: boolean): Buffer[] {
  if (m === leaves.length) return known ? [] : [mth(leaves)];
  const k = split(leaves.length);
  return m <= k ? [...subproof(m, leaves.slice(0, k), known), mth(leaves.slice(k))] : [...subproof(m - k, leaves.slice(k), false), mth(leaves.slice(0, k))];
}
const b64 = (buffer: Buffer) => buffer.toString("base64url");

// These passed on 0.3.0 as well. They pin merkle.ts to outside vectors while the audit code around it changes.
describe("merkle.ts against outside vectors (guard)", () => {
  it("matches the Certificate Transparency reference roots for 1 to 8 leaves", async () => {
    const inputs = ["", "00", "10", "2021", "3031", "40414243", "5051525354555657", "606162636465666768696a6b6c6d6e6f"].map((item) => Buffer.from(item, "hex"));
    const expected = [
      "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
      "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
      "aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77",
      "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
      "4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4",
      "76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef",
      "ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c",
      "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
    ];
    const leafHashes = await Promise.all(inputs.map((item) => merkleLeafHash(item)));
    const roots: string[] = [];
    for (let size = 1; size <= 8; size += 1) roots.push(Buffer.from(await merkleRoot(leafHashes.slice(0, size)), "base64url").toString("hex"));
    expect(roots).toEqual(expected);
    expect(Buffer.from(EMPTY_TREE_HASH, "base64url").toString("hex")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  it("agrees with an independent RFC 9162 reference for sizes up to 24 and refuses a shifted index or an edited path", async () => {
    const raw = Array.from({ length: 24 }, (_, index) => Buffer.from(`leaf-${index}`));
    const leafHashes = await Promise.all(raw.map((item) => merkleLeafHash(item)));
    const roots = [EMPTY_TREE_HASH];
    for (let size = 1; size <= raw.length; size += 1) {
      const root = await merkleRoot(leafHashes.slice(0, size));
      roots.push(root);
      expect(root).toBe(b64(mth(raw.slice(0, size))));
      for (let index = 0; index < size; index += 1) {
        const proof = await buildInclusionProof(leafHashes.slice(0, size), index, size);
        expect(proof).toEqual(path(index, raw.slice(0, size)).map(b64));
        const input = { leafHash: leafHashes[index], leafIndex: index, treeSize: size, path: proof, rootHash: root };
        expect(await verifyInclusionProof(input)).toBe(true);
        for (let other = 0; other < size; other += 1) if (other !== index) expect(await verifyInclusionProof({ ...input, leafIndex: other })).toBe(false);
        if (proof.length > 0) expect(await verifyInclusionProof({ ...input, path: proof.slice(0, -1) })).toBe(false);
        expect(await verifyInclusionProof({ ...input, path: [...proof, leafHashes[0]] })).toBe(false);
        expect(await verifyInclusionProof({ ...input, leafIndex: size })).toBe(false);
      }
    }
    for (let second = 1; second <= raw.length; second += 1) {
      for (let first = 1; first < second; first += 1) {
        const proof = await buildConsistencyProof(leafHashes.slice(0, second), first, second);
        expect(proof).toEqual(subproof(first, raw.slice(0, second), true).map(b64));
        const input = { firstSize: first, secondSize: second, firstRoot: roots[first], secondRoot: roots[second], proof };
        expect(await verifyConsistencyProof(input)).toBe(true);
        expect(await verifyConsistencyProof({ ...input, firstRoot: roots[first - 1] })).toBe(false);
        expect(await verifyConsistencyProof({ ...input, proof: proof.slice(0, -1) })).toBe(false);
        expect(await verifyConsistencyProof({ ...input, proof: [...proof, leafHashes[0]] })).toBe(false);
      }
    }
  }, 60_000);
});
