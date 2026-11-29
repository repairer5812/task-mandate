import { DatabaseSync } from "node:sqlite";
import { issueOnlineMandate, issuePersonAttestation, ONLINE_TASK, pairwiseId, type SignedAuditEntry, type SignedReceiptProof, type SignedTreeHead, thumbprint, verifyAuditConsistency, verifyAuditEntry, verifyReceiptProof, verifySignedTreeHead, verifyTaskAuditChain } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { mintTestSession } from "../src/auth/test-auth.js";
import { AUTHORITY, createWorld, ed25519, IDP, NOW, PERSON_SECRET, pub, reservationJson, SESSION_SECRET, SITE, taskRefOf } from "./fixture.js";

describe("signed receipts and RFC 9162 Merkle audit log", () => {
  it("records register, confirmed reservation proof, and revoke atomically and verifies offline", async () => {
    const world = await createWorld({ maxActions: 5 });
    try {
      expect(world.store.auditKeyId).toBe(await thumbprint(world.auditKey.pub));
      const token = await world.issue({ jti: "audit-1", taskId: "audit-task-1" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);

      const reserveRes = await world.reserve(await world.sign(token, reservationJson("op-1")));
      expect(reserveRes.status).toBe(200);
      const reservedBody = (await reserveRes.json()) as { status: string; proof: SignedReceiptProof };
      expect(reservedBody.status).toBe("confirmed");
      expect(await verifyReceiptProof(reservedBody.proof, world.auditKey.pub)).toBe(true);
      expect(reservedBody.proof.entry.body.event).toBe("reservation.confirmed");

      const revokeRes = await world.revoke(taskRef);
      expect(revokeRes.status).toBe(204);

      const readRes = await world.read(taskRef);
      expect(readRes.status).toBe(200);
      const readBody = (await readRes.json()) as { audit: SignedAuditEntry[]; proofs: Array<{ leafIndex: number; treeSize: number; path: string[] }>; treeHead: SignedTreeHead; auditPublicKey: JsonWebKey };
      expect(readBody.audit.map((item) => item.body.event)).toEqual(["task.registered", "reservation.confirmed", "task.revoked"]);
      expect(await verifyTaskAuditChain(readBody.audit, world.auditKey.pub, { origin: SITE, authorityId: AUTHORITY, taskRef })).toBe(true);
      expect(await verifySignedTreeHead(readBody.treeHead, world.auditKey.pub)).toBe(true);
      for (let index = 0; index < readBody.audit.length; index += 1) {
        expect(await verifyReceiptProof({ entry: readBody.audit[index], inclusion: readBody.proofs[index], treeHead: readBody.treeHead }, world.auditKey.pub)).toBe(true);
      }
    } finally {
      world.close();
    }
  });

  it("keeps O(log N) inclusion proofs small under multi-user traffic without leaking cross-user rows", async () => {
    const world = await createWorld({ seats: 40, maxActions: 30 });
    try {
      const otherSub = await pairwiseId(PERSON_SECRET, "person-2", SITE);
      const otherSession = await mintTestSession(SESSION_SECRET, { kind: "owner", iss: IDP, sub: otherSub });
      const otherPrincipal = await ed25519();
      const otherAgent = await ed25519();
      const otherPa = await issuePersonAttestation({ idpKey: world.idp.priv, idpIssuer: IDP, secret: PERSON_SECRET, personId: "person-2", audience: SITE, principalPublicKey: otherPrincipal.pub, durationSec: 86_400, now: NOW });
      const otherToken = await issueOnlineMandate({
        principalKey: otherPrincipal.priv,
        agentPublicKey: otherAgent.pub,
        audience: SITE,
        authorityId: AUTHORITY,
        task: { type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats: 1 } },
        limits: { maxActions: 30 },
        taskId: "other-task",
        taskBegin: NOW,
        taskEnd: new Date(NOW.getTime() + 86_400_000),
        personAttestation: otherPa,
        durationSec: 3600,
        now: NOW,
      });
      const otherRef = await taskRefOf(await world.register(otherToken, otherSession));
      expect((await world.chunk(otherRef, otherToken, otherSession)).status).toBe(204);

      const mineToken = await world.issue({ jti: "mine-1", taskId: "mine-task" });
      const mineRef = await taskRefOf(await world.register(mineToken));
      expect((await world.chunk(mineRef, mineToken)).status).toBe(204);
      expect((await world.reserve(await world.sign(mineToken, reservationJson("mine-op-1")))).status).toBe(200);

      for (let index = 0; index < 20; index += 1) {
        const res = await world.reserve(await world.sign(otherToken, reservationJson(`other-op-${index}`), { agentKey: otherAgent.priv }));
        expect(res.status).toBe(200);
      }

      const headBefore = (await (await world.app.request(`${SITE}/pilot/v1/audit/head`)).json()) as { treeHead: SignedTreeHead; publicKey: JsonWebKey };
      expect(headBefore.treeHead.treeSize).toBe(23);

      expect((await world.revoke(mineRef)).status).toBe(204);

      const viewed = (await (await world.read(mineRef)).json()) as { audit: SignedAuditEntry[]; proofs: Array<{ leafIndex: number; treeSize: number; path: string[] }>; treeHead: SignedTreeHead };
      expect(viewed.audit).toHaveLength(3);
      expect(viewed.audit.every((entry) => entry.body.taskRef === mineRef)).toBe(true);
      expect(viewed.treeHead.treeSize).toBe(24);
      for (let index = 0; index < viewed.audit.length; index += 1) {
        expect(viewed.proofs[index].path.length).toBeLessThanOrEqual(5);
        expect(await verifyReceiptProof({ entry: viewed.audit[index], inclusion: viewed.proofs[index], treeHead: viewed.treeHead }, world.auditKey.pub)).toBe(true);
      }

      const consistency = (await (await world.app.request(`${SITE}/pilot/v1/audit/consistency?from=${headBefore.treeHead.treeSize}`)).json()) as { proof: string[]; treeHead: SignedTreeHead };
      expect(consistency.proof.length).toBeLessThanOrEqual(6);
      expect(await verifyAuditConsistency(headBefore.treeHead, consistency.treeHead, consistency.proof, world.auditKey.pub)).toBe(true);

      const mineLeafIndex = viewed.audit[0].body.leafIndex;
      const crossRead = await world.app.request(`${SITE}/pilot/v1/audit/proof/${mineLeafIndex}`, { headers: { authorization: `Bearer ${otherSession}`, origin: SITE } });
      expect(crossRead.status).toBe(404);
      const agentRead = await world.app.request(`${SITE}/pilot/v1/audit/proof/${mineLeafIndex}`, { headers: { "agent-mandate": otherToken, origin: SITE } });
      expect(agentRead.status).toBe(401);
      const ownerLeaf = await world.app.request(`${SITE}/pilot/v1/audit/proof/${mineLeafIndex}`, { headers: { authorization: `Bearer ${world.session}`, origin: SITE } });
      expect(ownerLeaf.status).toBe(200);
      expect(await verifyReceiptProof((await ownerLeaf.json()) as SignedReceiptProof, world.auditKey.pub)).toBe(true);
    } finally {
      world.close();
    }
  });

  it("orders seat race winners strictly in the Merkle tree and detects SQLite log tampering", async () => {
    const world = await createWorld({ seats: 1, maxActions: 5 });
    let activeWorld: typeof world | undefined = world;
    try {
      const tokenA = await world.issue({ jti: "race-a", taskId: "race-task-a" });
      const tokenB = await world.issue({ jti: "race-b", taskId: "race-task-b" });
      const refA = await taskRefOf(await world.register(tokenA));
      const refB = await taskRefOf(await world.register(tokenB));
      expect((await world.chunk(refA, tokenA)).status).toBe(204);
      expect((await world.chunk(refB, tokenB)).status).toBe(204);

      const [resA, resB] = await Promise.all([world.reserve(await world.sign(tokenA, reservationJson("race-op-a"))), world.reserve(await world.sign(tokenB, reservationJson("race-op-b")))]);
      const bodyA = (await resA.json()) as { status: string; proof: SignedReceiptProof };
      const bodyB = (await resB.json()) as { status: string; proof: SignedReceiptProof };
      expect([bodyA.status, bodyB.status].sort()).toEqual(["aborted", "confirmed"]);
      expect(await verifyReceiptProof(bodyA.proof, world.auditKey.pub)).toBe(true);
      expect(await verifyReceiptProof(bodyB.proof, world.auditKey.pub)).toBe(true);
      expect(bodyA.proof.entry.body.leafIndex).not.toBe(bodyB.proof.entry.body.leafIndex);

      const snapshotBefore = (await (await world.app.request(`${SITE}/pilot/v1/audit/head`)).json()) as { treeHead: SignedTreeHead };
      expect((await world.revoke(refA)).status).toBe(204);
      const viewA = (await (await world.read(refA)).json()) as { audit: SignedAuditEntry[]; proofs: Array<{ leafIndex: number; treeSize: number; path: string[] }>; treeHead: SignedTreeHead };
      const headAfter = viewA.treeHead;
      const consistency = (await (await world.app.request(`${SITE}/pilot/v1/audit/consistency?from=${snapshotBefore.treeHead.treeSize}`)).json()) as { proof: string[] };
      expect(await verifyAuditConsistency(snapshotBefore.treeHead, headAfter, consistency.proof, world.auditKey.pub)).toBe(true);

      const strangerKey = await ed25519();
      expect(await verifyAuditEntry(viewA.audit[0], strangerKey.pub)).toBe(false);
      expect(await verifyTaskAuditChain([viewA.audit[0], viewA.audit[2]], world.auditKey.pub, { origin: SITE, authorityId: AUTHORITY, taskRef: refA })).toBe(false);

      const targetLeaf = viewA.audit[0].body.leafIndex;
      activeWorld.close();
      activeWorld = undefined;

      const rawDb = new DatabaseSync(world.filename);
      try {
        const row = rawDb.prepare("SELECT body_json FROM online_audit_log WHERE leaf_index = ?").get(targetLeaf) as { body_json: string };
        const edited = JSON.parse(row.body_json) as Record<string, unknown>;
        edited.at = 1;
        rawDb.prepare("UPDATE online_audit_log SET body_json = ? WHERE leaf_index = ?").run(JSON.stringify(edited), targetLeaf);
      } finally {
        rawDb.close();
      }

      const reopened = await import("../src/store/online-store.js").then((mod) => mod.openPilotStore(world.filename, { now: world.now, clockSkewSec: 30, auditKey: world.auditKey.priv, origin: SITE, authorityId: AUTHORITY }));
      try {
        const tampered = reopened.readTaskAudit(refA, { origin: SITE, authorityId: AUTHORITY });
        if (!tampered.ok) throw new Error(tampered.code);
        expect(await verifyAuditEntry(tampered.value.entries[0], pub(world.auditKey))).toBe(false);
      } finally {
        reopened.close();
      }
    } finally {
      activeWorld?.close();
    }
  });
});
