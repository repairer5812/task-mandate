import { onlineKeyIds, verifyAuditConsistency, verifyAuditEntry, verifyConsistencyProof, verifyReceiptProof, verifySignedTreeHead, verifyTaskAuditChain } from "@task-mandate/core";
import { afterEach, describe, expect, it } from "vitest";
import { createPgOnlineStore, type PgOnlineStore, type PgPoolLike } from "../src/index.js";
import { AUTHORITY, bound, ed25519, ORIGIN, openPair, owner, PG_URL, T0 } from "./pg-harness.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  const batch = closers.splice(0);
  for (const close of batch) await close();
});

const meta = { origin: ORIGIN, authorityId: AUTHORITY };

function cell(value: unknown): number {
  if (typeof value === "number" || typeof value === "string" || typeof value === "bigint") return Number(value);
  throw new Error("missing number");
}

async function count(pool: PgPoolLike, schema: string, table: string): Promise<number> {
  const result = await pool.query(`SELECT COUNT(*) AS n FROM "${schema}"."${table}"`);
  return cell(result.rows[0]?.n);
}

async function leafIndexes(pool: PgPoolLike, schema: string): Promise<number[]> {
  const result = await pool.query(`SELECT leaf_index FROM "${schema}"."tm_online_audit_log" ORDER BY leaf_index ASC`);
  return result.rows.map((row) => cell(row.leaf_index));
}

async function world(key?: JsonWebKey) {
  const pair = await openPair();
  closers.push(pair.end);
  const settings = { schema: pair.schema, now: () => new Date((T0 + 500) * 1000), clockSkewSec: 30, auditPrivateKey: key ?? ed25519(), origin: ORIGIN, authorityId: AUTHORITY };
  return { pair, settings, left: createPgOnlineStore(pair.left, settings), right: createPgOnlineStore(pair.right, settings), actor: owner() };
}

async function register(store: PgOnlineStore, tid: string, maxActions: number) {
  const actor = owner();
  const spec = bound(tid, T0, maxActions);
  const registered = await store.registerTask({ actor, bound: spec });
  if (!registered.ok) throw new Error(registered.code);
  const chunk = await store.registerChunk({ actor, taskRef: registered.value.taskRef, jti: `jti-${tid}`, tokenHash: `hash-${tid}`, nbf: spec.tbeg, exp: T0 + 50_000, bound: spec });
  if (!chunk.ok) throw new Error(chunk.code);
  return { spec, taskRef: registered.value.taskRef, actor };
}

function reservation(spec: Awaited<ReturnType<typeof register>>["spec"], tid: string, operationId: string, nonce: string) {
  return { bound: spec, jti: `jti-${tid}`, tokenHash: `hash-${tid}`, nonce, nonceTtlSec: 600, clockSkewSec: 30, facility: "room-3", slot: "S1", seats: 1, operationId, contentHash: operationId, onePerPerson: false, taskSlotKey: `slot-${tid}`, minSwitchSec: 600 };
}

describe.skipIf(!PG_URL)("postgres online audit", () => {
  it("confirms one seat under concurrent commit and revoke, with dense leaf indexes", async () => {
    const { pair, left, right, actor } = await world();
    const [taskA, taskB] = await Promise.all([register(left, "race-a", 20), register(right, "race-b", 5)]);
    await left.seedSeats("room-3", "S1", 1);
    const admits = await Promise.all(Array.from({ length: 6 }, (_, index) => (index % 2 === 0 ? left : right).admit(reservation(taskA.spec, "race-a", `race-op-${index}`, `race-${index}`))));
    expect(admits.every((result) => result.ok)).toBe(true);
    const ids = admits.map((result) => (result.ok ? result.value.receiptId : ""));
    await Promise.all([...ids.map((receiptId, index) => (index % 2 === 0 ? left : right).commitReservation({ receiptId })), right.revokeTask({ actor, taskRef: taskB.taskRef })]);
    const view = await left.readTask({ actor, taskRef: taskA.taskRef });
    if (!view.ok) throw new Error(view.code);
    expect(view.value.receipts.filter((item) => item.status === "confirmed")).toHaveLength(1);
    expect(view.value.receipts.filter((item) => item.status === "aborted")).toHaveLength(5);
    const indexes = await leafIndexes(pair.left, pair.schema);
    expect(indexes).toEqual(indexes.map((_, index) => index));
    expect(new Set(indexes).size).toBe(indexes.length);
  });

  it("verifies receipt proofs, the task chain, consistency, and leaf authorization", async () => {
    const { left, actor } = await world();
    const task = await register(left, "audit-a", 5);
    await left.seedSeats("room-3", "S1", 4);
    const before = await left.readTreeHead(meta);
    if (!before.ok) throw new Error(before.code);
    const admitted = await left.admit(reservation(task.spec, "audit-a", "op-confirm", "nonce-confirm"));
    if (!admitted.ok) throw new Error(admitted.code);
    const committed = await left.commitReservation({ receiptId: admitted.value.receiptId });
    if (!committed.ok || committed.value.status !== "confirmed") throw new Error("commit");
    const confirmed = await left.readReceiptProof(admitted.value.receiptId, "confirmed");
    if (!confirmed.ok) throw new Error(confirmed.code);
    expect(await verifyReceiptProof(confirmed.value, left.auditPublicKey)).toBe(true);
    const releasedAdmit = await left.admit(reservation(task.spec, "audit-a", "op-abort", "nonce-abort"));
    if (!releasedAdmit.ok) throw new Error(releasedAdmit.code);
    const released = await left.releaseReservation({ receiptId: releasedAdmit.value.receiptId });
    if (!released.ok || released.value.status !== "aborted") throw new Error("release");
    const aborted = await left.readReceiptProof(releasedAdmit.value.receiptId, "aborted");
    if (!aborted.ok) throw new Error(aborted.code);
    expect(await verifyReceiptProof(aborted.value, left.auditPublicKey)).toBe(true);
    const revoked = await left.revokeTask({ actor, taskRef: task.taskRef });
    if (!revoked.ok) throw new Error(revoked.code);
    const bundle = await left.readTaskAudit(task.taskRef, meta);
    if (!bundle.ok) throw new Error(bundle.code);
    expect(await verifyTaskAuditChain(bundle.value.entries, left.auditPublicKey, { origin: ORIGIN, authorityId: AUTHORITY, taskRef: task.taskRef })).toBe(true);
    expect(await verifySignedTreeHead(bundle.value.treeHead, left.auditPublicKey)).toBe(true);
    const after = await left.readTreeHead(meta);
    if (!after.ok) throw new Error(after.code);
    const consistency = await left.readConsistency(before.value.treeHead.treeSize, after.value.treeHead.treeSize, meta);
    if (!consistency.ok) throw new Error(consistency.code);
    expect(await verifyAuditConsistency(before.value.treeHead, consistency.value.treeHead, consistency.value.proof, left.auditPublicKey)).toBe(true);
    const leaf = bundle.value.entries[0]?.body.leafIndex ?? 0;
    const agent = await left.readLeafProof({ kind: "agent", keyId: "agent-key" }, leaf);
    expect(agent.ok).toBe(false);
    if (!agent.ok) expect(agent.httpStatus).toBe(401);
    const stranger = await left.readLeafProof({ kind: "owner", iss: "https://idp.example", sub: "other-owner" }, leaf);
    expect(stranger.ok).toBe(false);
    if (!stranger.ok) expect(stranger.httpStatus).toBe(404);
    const owned = await left.readLeafProof(actor, leaf);
    expect(owned.ok).toBe(true);
    if (owned.ok) expect(await verifyReceiptProof(owned.value, owned.value.publicKey)).toBe(true);
  });

  it("verifies entries and consistency across an audit key rotation", async () => {
    const key1 = ed25519();
    const key2 = ed25519();
    const { pair, settings, left } = await world(key1);
    const task = await register(left, "rotate-a", 2);
    await left.seedSeats("room-3", "S1", 2);
    const admitted = await left.admit(reservation(task.spec, "rotate-a", "op-rotate", "nonce-rotate"));
    if (!admitted.ok) throw new Error(admitted.code);
    expect((await left.commitReservation({ receiptId: admitted.value.receiptId })).ok).toBe(true);
    const oldHead = await left.readTreeHead(meta);
    if (!oldHead.ok) throw new Error(oldHead.code);
    const rotated = createPgOnlineStore(pair.right, { ...settings, auditPrivateKey: key2 });
    expect((await rotated.revokeTask({ actor: owner(), taskRef: task.taskRef })).ok).toBe(true);
    const newHead = await rotated.readTreeHead(meta);
    if (!newHead.ok) throw new Error(newHead.code);
    const keys = await rotated.listAuditPublicKeys();
    expect(keys.map((item) => item.keyId).sort()).toEqual([left.auditKeyId, rotated.auditKeyId].sort());
    const bundle = await rotated.readTaskAudit(task.taskRef, meta);
    if (!bundle.ok) throw new Error(bundle.code);
    for (const entry of bundle.value.entries) {
      const key = keys.find((item) => item.keyId === entry.keyId);
      expect(key).toBeTruthy();
      if (key) expect(await verifyAuditEntry(entry, key.publicKey)).toBe(true);
    }
    expect(await verifySignedTreeHead(oldHead.value.treeHead, left.auditPublicKey)).toBe(true);
    expect(await verifySignedTreeHead(newHead.value.treeHead, rotated.auditPublicKey)).toBe(true);
    const consistency = await rotated.readConsistency(oldHead.value.treeHead.treeSize, newHead.value.treeHead.treeSize, meta);
    if (!consistency.ok) throw new Error(consistency.code);
    expect(await verifyConsistencyProof({ firstSize: oldHead.value.treeHead.treeSize, secondSize: newHead.value.treeHead.treeSize, firstRoot: oldHead.value.treeHead.rootHash, secondRoot: newHead.value.treeHead.rootHash, proof: consistency.value.proof })).toBe(true);
  });

  it("toggles keys, writes, and outage, then cleans only expired rows", async () => {
    const { pair, left, actor } = await world();
    const task = await register(left, "admin-a", 5);
    const first = await left.admit(reservation(task.spec, "admin-a", "op-admin", "nonce-admin"));
    expect(first.ok).toBe(true);
    await left.setKeyActive(onlineKeyIds(task.spec).principal, false);
    const inactive = await left.admit(reservation(task.spec, "admin-a", "op-admin-2", "nonce-admin-2"));
    expect(inactive.ok).toBe(false);
    if (!inactive.ok) expect(inactive.code).toBe("KEY_INACTIVE");
    await left.setKeyActive(onlineKeyIds(task.spec).principal, true);
    await left.setWritesOpen(false);
    const closed = await left.admit(reservation(task.spec, "admin-a", "op-admin-3", "nonce-admin-3"));
    expect(closed.ok).toBe(false);
    if (!closed.ok) expect(closed.code).toBe("STATUS_UNAVAILABLE");
    await left.setWritesOpen(true);
    await left.setOutage(true);
    const hidden = await left.readTask({ actor, taskRef: task.taskRef });
    expect(hidden.ok).toBe(false);
    if (!hidden.ok) expect(hidden.httpStatus).toBe(503);
    await left.setOutage(false);
    expect((await left.revokeTask({ actor, taskRef: task.taskRef })).ok).toBe(true);
    const tasksBefore = await count(pair.left, pair.schema, "tm_online_tasks");
    const journalBefore = await count(pair.left, pair.schema, "tm_online_journal");
    const auditBefore = await count(pair.left, pair.schema, "tm_online_audit_log");
    await pair.left.query(`INSERT INTO "${pair.schema}"."tm_online_nonces" (nonce, expires_at) VALUES ('old-nonce', 1)`);
    await pair.left.query(`INSERT INTO "${pair.schema}"."tm_online_chunks" (task_key, jti, token_hash, nbf, exp) VALUES ('expired-task', 'old-jti', 'h', 1, 10)`);
    const dead = JSON.stringify({ displaced: [{ taskKey: "old", agentKeyId: "a", expiresAt: 10 }] });
    const live = JSON.stringify({ current: { taskKey: "live", agentKeyId: "a", taskBegin: 1, claimedAt: 1, expiresAt: 5_000_000_000 }, displaced: [] });
    await pair.left.query(`INSERT INTO "${pair.schema}"."tm_online_people" (person_key, state) VALUES ('dead-person', $1), ('live-person', $2)`, [dead, live]);
    await left.cleanup(1_000, 0);
    const expiredNonce = await pair.left.query(`SELECT nonce FROM "${pair.schema}"."tm_online_nonces" WHERE nonce = 'old-nonce'`);
    const expiredChunk = await pair.left.query(`SELECT jti FROM "${pair.schema}"."tm_online_chunks" WHERE jti = 'old-jti'`);
    const people = await pair.left.query(`SELECT person_key FROM "${pair.schema}"."tm_online_people" ORDER BY person_key`);
    expect(expiredNonce.rows).toHaveLength(0);
    expect(expiredChunk.rows).toHaveLength(0);
    expect(people.rows.map((row) => row.person_key)).toEqual(["live-person"]);
    expect(await count(pair.left, pair.schema, "tm_online_tasks")).toBe(tasksBefore);
    expect(await count(pair.left, pair.schema, "tm_online_journal")).toBe(journalBefore);
    expect(await count(pair.left, pair.schema, "tm_online_audit_log")).toBe(auditBefore);
  });

  it("signs the right head for a database written before 0.4.0 stored the tree size", async () => {
    const { pair, left } = await world();
    await register(left, "upgrade-a", 5);
    await register(left, "upgrade-b", 5);
    const before = await left.readTreeHead(meta);
    if (!before.ok) throw new Error(before.code);
    await pair.left.query(`UPDATE "${pair.schema}"."tm_online_meta" SET audit_tree_size = 0, audit_root_hash = '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU' WHERE id = 1`);
    const after = await left.readTreeHead(meta);
    if (!after.ok) throw new Error(after.code);
    expect(after.value.treeHead.treeSize).toBe(before.value.treeHead.treeSize);
    expect(after.value.treeHead.rootHash).toBe(before.value.treeHead.rootHash);
    expect(after.value.treeHead.treeSize).toBe(await count(pair.left, pair.schema, "tm_online_audit_log"));
  });
});
