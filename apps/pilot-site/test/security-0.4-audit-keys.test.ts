// Regression tests for the 2026-12-11 pilot review: a rotated audit key is not trusted past its rotation point.
// docs/features/0.4.0-security.md condition 24. In 0.3.0 the key list carried no state, and a pinned client accepted a head and a receipt signed with the old key.
import { type AuditPinState, merkleNodeHash, type SignedReceiptProof, type SignedTreeHead, signAuditEntry, signTreeHead, taskAuditGenesisHash, thumbprint, verifyPinnedReceipt, verifyPinnedTreeHead } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { AUTHORITY, createWorld, ed25519, type KeyPair, NOW, reservationJson, SITE, taskRefOf, type World } from "./fixture.js";
import { mgmt } from "./security-0.4-helpers.js";

interface PublishedKey {
  keyId: string;
  publicKey: JsonWebKey;
  status: string;
  retiredAtTreeSize?: number;
}

interface Rotated {
  world: World;
  next: KeyPair;
  oldId: string;
  nextId: string;
}

/** Leaves 0 and 1 under the first key, rotation at tree size 2, then leaves 2 and 3 under the next key. */
async function rotated(): Promise<Rotated> {
  const world = await createWorld({ maxActions: 3 });
  const token = await world.issue({ jti: "ring", taskId: "ring-task" });
  const taskRef = await taskRefOf(await world.register(token));
  expect((await world.chunk(taskRef, token)).status).toBe(204);
  expect((await world.reserve(await world.sign(token, reservationJson("ring-op")))).status).toBe(200);
  const next = await ed25519();
  world.setNow(new Date(NOW.getTime() + 5_000));
  world.store.rotateAuditKey(next.priv);
  const second = await taskRefOf(await world.register(await world.issue({ jti: "ring-b", taskId: "ring-second" })));
  expect((await world.revoke(second)).status).toBe(204);
  return { world, next, oldId: await thumbprint(world.auditKey.pub), nextId: await thumbprint(next.pub) };
}

/** `retiredKeys` maps a key id to the tree size at its rotation. 0.3.0 has no such field, hence the cast. */
function pinOf(state: { pinnedKeys: readonly JsonWebKey[]; retiredKeys: Record<string, number>; lastHead?: SignedTreeHead }): AuditPinState {
  return { origin: SITE, authorityId: AUTHORITY, ...state } as unknown as AuditPinState;
}

describe("audit key rotation (condition 24)", () => {
  it("publishes each audit key with its state and the tree size at rotation", async () => {
    const { world, next, oldId, nextId } = await rotated();
    try {
      const discovery = (await (await world.app.request(`${SITE}/.well-known/task-mandate`)).json()) as { auditKeys?: PublishedKey[]; auditPublicKeys: JsonWebKey[] };
      // The plain JWK list stays as it was, oldest first.
      expect(discovery.auditPublicKeys.map((key) => key.x)).toEqual([world.auditKey.pub.x, next.pub.x]);
      const keys = discovery.auditKeys ?? [];
      expect(keys.map((key) => key.keyId)).toEqual([oldId, nextId]);
      expect(keys[0]).toMatchObject({ keyId: oldId, status: "retired", retiredAtTreeSize: 2, publicKey: { kty: "OKP", crv: "Ed25519", x: world.auditKey.pub.x } });
      expect(keys[1]).toMatchObject({ keyId: nextId, status: "active", publicKey: { kty: "OKP", crv: "Ed25519", x: next.pub.x } });
      expect(keys[1]?.retiredAtTreeSize).toBeUndefined();
      const head = (await (await world.app.request(`${SITE}/pilot/v1/audit/head`)).json()) as { auditKeys?: PublishedKey[] };
      expect(head.auditKeys).toEqual(keys);
    } finally {
      world.close();
    }
  });

  it("refuses a head and a receipt signed with the retired key past the rotation point", async () => {
    const { world, oldId } = await rotated();
    try {
      const live = (await (await world.app.request(`${SITE}/pilot/v1/audit/head`)).json()) as { treeHead: SignedTreeHead };
      expect(live.treeHead.treeSize).toBe(4);
      const start = pinOf({ pinnedKeys: world.store.auditPublicKeys(), retiredKeys: { [oldId]: 2 } });
      const pinned = await verifyPinnedTreeHead(start, live.treeHead);
      if (!pinned.ok) throw new Error(pinned.reason);

      // An entry the old key signed before the rotation still verifies.
      const before = (await (await world.app.request(`${SITE}/pilot/v1/audit/proof/1`, { headers: mgmt(world.session) })).json()) as SignedReceiptProof;
      expect(before.entry.keyId).toBe(oldId);
      expect((await verifyPinnedReceipt(pinned.nextPin, before)).ok).toBe(true);

      // The holder of the old private key appends leaf 4 and signs a head of size 5. Only public data is used besides that key.
      const later = Math.floor(NOW.getTime() / 1000) + 86_400;
      const entry = await signAuditEntry(
        {
          version: 1,
          leafIndex: 4,
          taskRef: "forged-task",
          taskSeq: 1,
          prevTaskHash: await taskAuditGenesisHash(SITE, AUTHORITY, "forged-task"),
          event: "reservation.confirmed",
          origin: SITE,
          authorityId: AUTHORITY,
          generation: 1,
          at: later,
          receiptId: "forged-receipt",
          operationId: "forged-op",
          status: "confirmed",
          contentHash: "x",
          facility: "room-3",
          slot: "S1",
          seats: 1,
        },
        world.auditKey.priv,
      );
      const treeHead = await signTreeHead({ version: 1, origin: SITE, authorityId: AUTHORITY, treeSize: 5, rootHash: await merkleNodeHash(live.treeHead.rootHash, entry.leafHash), at: later }, world.auditKey.priv);
      const forged: SignedReceiptProof = { entry, inclusion: { leafIndex: 4, treeSize: 5, path: [live.treeHead.rootHash] }, treeHead };
      expect((await verifyPinnedTreeHead(pinned.nextPin, treeHead, [entry.leafHash])).ok).toBe(false);
      expect((await verifyPinnedReceipt(pinned.nextPin, forged, [entry.leafHash])).ok).toBe(false);
    } finally {
      world.close();
    }
  });
});
