import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bindOwner, issueOnlineMandate, issuePersonAttestation, ONLINE_TASK, openOnlineMandate, pairwiseId, thumbprint } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { createPilotApp } from "../src/app.js";
import { mintTestSession } from "../src/auth/test-auth.js";
import { openPilotStore } from "../src/store/online-store.js";
import { AUTHORITY, CONSTRAINTS, createWorld, ed25519, HANDLER_SECRET, IDP, NOW, PERSON_SECRET, pub, reservationJson, SESSION_SECRET, SITE, taskRefOf } from "./fixture.js";

function taskCount(filename: string): number {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const row = db.prepare("SELECT COUNT(*) AS count FROM online_tasks").get() as { count: number };
    return Number(row.count);
  } finally {
    db.close();
  }
}

describe("pilot intake security hardening", () => {
  it("rejects mismatched audience at task registration without creating a row", async () => {
    const world = await createWorld();
    const wrongAud = await world.issue({ audience: "https://other.example" });
    const response = await world.register(wrongAud);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "AUD_MISMATCH" });
    world.close();
    expect(taskCount(world.filename)).toBe(0);
  });

  it("rejects untrusted principal issuers when trustedIssuers is configured", async () => {
    const filename = join(mkdtempSync(join(tmpdir(), "pilot-trust-")), "state.sqlite");
    const store = openPilotStore(filename, { now: () => NOW, clockSkewSec: 30, allowEphemeralAuditKey: true });
    const idp = await ed25519();
    const trustedPrincipal = await ed25519();
    const untrustedPrincipal = await ed25519();
    const agent = await ed25519();
    const trustedIss = `urn:jwk-thumbprint:sha-256:${await thumbprint(pub(trustedPrincipal))}`;
    const app = createPilotApp({ origin: SITE, authorityId: AUTHORITY, store, handlerSecret: HANDLER_SECRET, sessionSecret: SESSION_SECRET, allowTestAuth: true, allowEphemeralAuditKey: true, personIssuers: [{ iss: IDP, jwks: [pub(idp)] }], now: () => NOW, trustedIssuers: [trustedIss] });
    const ownerSub = await pairwiseId(PERSON_SECRET, "person-1", SITE);
    const session = await mintTestSession(SESSION_SECRET, { kind: "owner", iss: IDP, sub: ownerSub });
    const pa = await issuePersonAttestation({ idpKey: idp.priv, idpIssuer: IDP, secret: PERSON_SECRET, personId: "person-1", audience: SITE, principalPublicKey: untrustedPrincipal.pub, durationSec: 86_400, now: NOW });
    const token = await issueOnlineMandate({
      principalKey: untrustedPrincipal.priv,
      agentPublicKey: agent.pub,
      audience: SITE,
      authorityId: AUTHORITY,
      task: { type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats: 1 } },
      limits: { maxActions: 3 },
      taskId: "task-untrusted",
      taskBegin: NOW,
      taskEnd: new Date(NOW.getTime() + 86_400_000),
      personAttestation: pa,
      durationSec: 3600,
      now: NOW,
    });
    const response = await app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: { authorization: `Bearer ${session}`, origin: SITE, "content-type": "application/json" }, body: JSON.stringify({ consent: true, mandate: token }) });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "ISSUER_NOT_TRUSTED" });
    store.close();
    expect(taskCount(filename)).toBe(0);
  });

  it("rejects expired or oversized lifetime mandates at task registration", async () => {
    const world = await createWorld();
    const longEnd = new Date(NOW.getTime() + 2 * 86_400_000);
    const longPa = await issuePersonAttestation({ idpKey: world.idp.priv, idpIssuer: IDP, secret: PERSON_SECRET, personId: "person-1", audience: SITE, principalPublicKey: world.principal.pub, durationSec: 2 * 86_400, now: NOW });
    const oversized = await world.issue({ taskId: "task-long", taskEnd: longEnd, durationSec: 90_000, personAttestation: longPa });
    const tooLong = await world.register(oversized);
    expect(tooLong.status).toBe(403);
    expect(await tooLong.json()).toMatchObject({ code: "LIFETIME_TOO_LONG" });

    const valid = await world.issue({ taskId: "task-exp" });
    world.setNow(new Date(NOW.getTime() + 7_200_000));
    const expired = await world.register(valid);
    expect(expired.status).toBe(403);
    expect(await expired.json()).toMatchObject({ code: "EXPIRED" });
    world.close();
    expect(taskCount(world.filename)).toBe(0);
  });

  it("enforces maxBodyBytes on task registration and chunk endpoints", async () => {
    const world = await createWorld();
    const token = await world.issue();
    const oversizedTask = JSON.stringify({ consent: true, mandate: token, pad: "x".repeat(1_050_000) });
    const resTask = await world.app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE, "content-type": "application/json" }, body: oversizedTask });
    expect(resTask.status).toBe(403);
    expect(await resTask.json()).toMatchObject({ code: "BODY_TOO_LARGE" });

    const created = await world.register(token);
    expect(created.status).toBe(201);
    const taskRef = await taskRefOf(created);
    const oversizedChunk = JSON.stringify({ mandate: token, pad: "x".repeat(1_050_000) });
    const resChunk = await world.app.request(`${SITE}/pilot/v1/tasks/${taskRef}/chunks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE, "content-type": "application/json" }, body: oversizedChunk });
    expect(resChunk.status).toBe(403);
    expect(await resChunk.json()).toMatchObject({ code: "BODY_TOO_LARGE" });
    world.close();
  });

  it("rejects wrong handler header on commit and still allows pre-registering future-nbf chunks", async () => {
    const world = await createWorld();
    const first = await world.issue({ jti: "chunk-1", durationSec: 1800 });
    const taskRef = await taskRefOf(await world.register(first));
    expect((await world.chunk(taskRef, first)).status).toBe(204);

    const futureChunk = await world.issue({ jti: "chunk-2", notBefore: new Date(NOW.getTime() + 1_800_000), durationSec: 1800 });
    const registeredNext = await world.chunk(taskRef, futureChunk);
    expect(registeredNext.status).toBe(204);

    const req = await world.sign(first, reservationJson("op-1"));
    const admitted = await world.reserve(req, new Headers({ "x-pilot-defer": HANDLER_SECRET }));
    expect(admitted.status).toBe(202);
    const { receiptId } = (await admitted.json()) as { receiptId: string };

    const badCommit = await world.app.request(`${SITE}/pilot/v1/reservations/${receiptId}/commit`, { method: "POST", headers: { "x-pilot-handler": "wrong-secret" } });
    expect(badCommit.status).toBe(401);
    expect(await badCommit.json()).toMatchObject({ code: "AUTH_REQUIRED" });

    const goodCommit = await world.commit(receiptId);
    expect(goodCommit.status).toBe(200);
    world.close();
  });

  it("keeps NUL-separated task, key, and person identifiers distinct in SQLite", async () => {
    const world = await createWorld();
    const first = await world.issue({ jti: "nul-a", taskId: "task-a" });
    const second = await world.issue({ jti: "nul-b", taskId: "task-b" });
    const refA = await taskRefOf(await world.register(first));
    const refB = await taskRefOf(await world.register(second));
    expect((await world.chunk(refA, first)).status).toBe(204);
    expect((await world.chunk(refB, second)).status).toBe(204);

    const openFirst = await openOnlineMandate(first, [...CONSTRAINTS]);
    const openSecond = await openOnlineMandate(second, [...CONSTRAINTS]);
    if (!openFirst.ok || !openSecond.ok) throw new Error("expected valid mandates");

    const personA = `${IDP}\u0000person-a`;
    const personB = `${IDP}\u0000person-b`;
    const resA = await world.store.admit({
      bound: bindOwner(openFirst.mandate, IDP, world.ownerSub),
      jti: openFirst.mandate.jti,
      tokenHash: openFirst.mandate.tokenHash,
      nonce: "nonce-nul-a",
      nonceTtlSec: 600,
      clockSkewSec: 30,
      facility: "room-3",
      slot: "S1",
      seats: 1,
      operationId: "op-nul-a",
      contentHash: "op-nul-a",
      onePerPerson: true,
      personKey: personA,
      taskSlotKey: "slot-nul-a",
      minSwitchSec: 600,
    });
    const resB = await world.store.admit({
      bound: bindOwner(openSecond.mandate, IDP, world.ownerSub),
      jti: openSecond.mandate.jti,
      tokenHash: openSecond.mandate.tokenHash,
      nonce: "nonce-nul-b",
      nonceTtlSec: 600,
      clockSkewSec: 30,
      facility: "room-3",
      slot: "S1",
      seats: 1,
      operationId: "op-nul-b",
      contentHash: "op-nul-b",
      onePerPerson: true,
      personKey: personB,
      taskSlotKey: "slot-nul-b",
      minSwitchSec: 600,
    });
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    expect(world.store.personState(personA)).toContain("slot-nul-a");
    expect(world.store.personState(personB)).toContain("slot-nul-b");
    world.close();

    const db = new DatabaseSync(world.filename, { readOnly: true });
    try {
      const taskKeys = (db.prepare("SELECT task_key FROM online_tasks").all() as Array<{ task_key: string }>).map((row) => row.task_key);
      const keyIds = (db.prepare("SELECT key_id FROM online_keys").all() as Array<{ key_id: string }>).map((row) => row.key_id);
      const personKeys = (db.prepare("SELECT person_key FROM online_people").all() as Array<{ person_key: string }>).map((row) => row.person_key);
      expect(taskKeys).toHaveLength(2);
      expect(keyIds.length).toBeGreaterThanOrEqual(3);
      expect(personKeys).toHaveLength(2);
      expect([...taskKeys, ...keyIds, ...personKeys].every((value) => !value.includes("\u0000"))).toBe(true);
    } finally {
      db.close();
    }
  });
});
