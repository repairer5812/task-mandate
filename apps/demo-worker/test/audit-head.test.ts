import { runInDurableObject } from "cloudflare:test";
import { EMPTY_TREE_HASH, type SignedTreeHead, verifyAuditConsistency, verifyReceiptProof, verifySignedTreeHead } from "@task-mandate/core";
import type { CivilAuditProof } from "@task-mandate/demo-site";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMandate, call, civilLogStub, ed25519, meterRows, ORIGIN, resetAll, signedApply } from "./helpers";

beforeEach(resetAll);

interface Head {
  treeHead: SignedTreeHead;
  publicKey: JsonWebKey;
}

async function readHead(): Promise<Head> {
  return (await (await call(`${ORIGIN}/civil/audit/head`)).json()) as Head;
}

async function seedLeaves(count: number): Promise<void> {
  await runInDurableObject(civilLogStub(), (_instance, state) => {
    for (let i = 0; i < count; i++) state.storage.sql.exec("INSERT INTO civil_audit_log (leaf_index, task_ref, task_seq, leaf_hash, entry_json) VALUES (?, ?, 1, ?, '{}')", i, `seed-${i}`, EMPTY_TREE_HASH);
  });
}

describe("audit head", () => {
  it("a head poll reads a fixed number of rows however long the log is", async () => {
    const empty = await readHead();
    expect(empty.treeHead.treeSize).toBe(0);
    await seedLeaves(2000);
    // The first read after a change hashes the log once and stores the root.
    const first = await meterRows((store) => store.readCivilAuditHead(ORIGIN, 1));
    expect(first.read).toBeGreaterThan(2000);
    const polls = [await meterRows((store) => store.readCivilAuditHead(ORIGIN, 2)), await meterRows((store) => store.readCivilAuditHead(ORIGIN, 3))];
    for (const poll of polls) {
      expect(poll.read).toBeLessThanOrEqual(4);
      expect(poll.written).toBe(0);
    }

    const head = await readHead();
    expect(head.treeHead.treeSize).toBe(2000);
    expect(await verifySignedTreeHead(head.treeHead, head.publicKey)).toBe(true);
    const consistency = (await (await call(`${ORIGIN}/civil/audit/consistency?from=0`)).json()) as { treeHead: SignedTreeHead; proof: string[]; publicKey: JsonWebKey };
    expect(head.treeHead.rootHash).toBe(consistency.treeHead.rootHash);
    expect(await verifyAuditConsistency(empty.treeHead, consistency.treeHead, consistency.proof, consistency.publicKey)).toBe(true);
  });

  it("the stored root follows every new leaf", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const mandate = await applyMandate(principal, agent, { maxActions: 3 });
    let previous = await readHead();
    for (let i = 1; i <= 3; i++) {
      const applied = await signedApply({}, mandate, agent.priv, "203.0.113.50");
      expect(applied.status).toBe(200);
      const audit = ((await applied.json()) as { audit: CivilAuditProof }).audit;
      expect(await verifyReceiptProof(audit, audit.publicKey)).toBe(true);
      const head = await readHead();
      expect(head.treeHead.treeSize).toBe(i);
      expect(head.treeHead.rootHash).toBe(audit.treeHead.rootHash);
      const consistency = (await (await call(`${ORIGIN}/civil/audit/consistency?from=${previous.treeHead.treeSize}&to=${i}`)).json()) as { treeHead: SignedTreeHead; proof: string[]; publicKey: JsonWebKey };
      expect(await verifyAuditConsistency(previous.treeHead, consistency.treeHead, consistency.proof, consistency.publicKey)).toBe(true);
      previous = head;
    }
  });

  it("reset clears the stored root", async () => {
    await seedLeaves(3);
    expect((await readHead()).treeHead.treeSize).toBe(3);
    await resetAll();
    const head = await readHead();
    expect(head.treeHead.treeSize).toBe(0);
    expect(head.treeHead.rootHash).toBe(EMPTY_TREE_HASH);
  });
});
