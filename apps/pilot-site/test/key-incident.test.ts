import { DatabaseSync } from "node:sqlite";
import { bindOwner, issueOnlineMandate, issuePersonAttestation, ONLINE_TASK, onlineKeyIds, openOnlineMandate } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { AUTHORITY, CONSTRAINTS, createWorld, ed25519, HANDLER_SECRET, IDP, type KeyPair, NOW, PERSON_SECRET, reservationJson, SITE, taskRefOf, type World } from "./fixture.js";

function keyActive(filename: string, keyId: string): number {
  const db = new DatabaseSync(filename);
  try {
    const row = db.prepare("SELECT active FROM online_keys WHERE key_id = ?").get(keyId) as { active: number | bigint } | undefined;
    return row ? Number(row.active) : -1;
  } finally {
    db.close();
  }
}

async function idsFor(world: World, token: string) {
  const opened = await openOnlineMandate(token, [...CONSTRAINTS]);
  if (!opened.ok) throw new Error(opened.code);
  return onlineKeyIds(bindOwner(opened.mandate, IDP, world.ownerSub));
}

async function mandate(world: World, principal: KeyPair, agent: KeyPair, taskId: string): Promise<string> {
  const person = await issuePersonAttestation({ idpKey: world.idp.priv, idpIssuer: IDP, secret: PERSON_SECRET, personId: "person-1", audience: SITE, principalPublicKey: principal.pub, durationSec: 86_400, now: NOW });
  return issueOnlineMandate({
    principalKey: principal.priv,
    agentPublicKey: agent.pub,
    audience: SITE,
    authorityId: AUTHORITY,
    task: { type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats: 1 } },
    limits: { maxActions: 3 },
    taskId,
    taskBegin: NOW,
    taskEnd: new Date(NOW.getTime() + 86_400_000),
    personAttestation: person,
    durationSec: 3600,
    now: NOW,
  });
}

describe("inactive key and a new tid", () => {
  it("keeps a revoked task revoked and blocks a new tid that reuses the principal", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "old", taskId: "task-old" });
      const other = await world.issue({ jti: "other", taskId: "task-other" });
      const taskRef = await taskRefOf(await world.register(token));
      const otherRef = await taskRefOf(await world.register(other));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      expect((await world.chunk(otherRef, other)).status).toBe(204);
      expect((await world.revoke(taskRef)).status).toBe(204);
      const pending = await world.reserve(await world.sign(other, reservationJson("held")), new Headers({ "x-pilot-defer": HANDLER_SECRET }));
      const receiptId = ((await pending.json()) as { receiptId: string }).receiptId;
      const ids = await idsFor(world, token);
      world.store.setKeyActive(ids.principal, false);

      const continued = await world.register(await world.issue({ jti: "continued", taskId: "task-new" }));
      expect(continued.status).toBe(403);
      expect(await continued.json()).toMatchObject({ code: "KEY_INACTIVE" });
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "revoked", generation: 2, pending: 0, confirmed: 0 });
      expect(keyActive(world.filename, ids.principal)).toBe(0);

      const committed = await world.commit(receiptId);
      expect(await committed.json()).toMatchObject({ status: "aborted" });
      const denied = await world.reserve(await world.sign(other, reservationJson("after-key")));
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ code: "KEY_INACTIVE" });
      expect(world.store.inspect(otherRef)).toMatchObject({ status: "active", generation: 1, pending: 0, confirmed: 0 });
      expect(world.store.seatRemaining("room-3", "S1")).toBe(4);

      const freshPrincipal = await ed25519();
      const created = await world.register(await mandate(world, freshPrincipal, world.agent, "task-fresh"));
      expect(created.status).toBe(201);
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "revoked", generation: 2 });
    } finally {
      world.close();
    }
  });

  it("blocks a new tid that reuses an inactive agent key", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "agent-old", taskId: "task-agent" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.revoke(taskRef)).status).toBe(204);
      const ids = await idsFor(world, token);
      world.store.setKeyActive(ids.agent, false);
      const freshPrincipal = await ed25519();
      const continued = await world.register(await mandate(world, freshPrincipal, world.agent, "task-agent-new"));
      expect(continued.status).toBe(403);
      expect(await continued.json()).toMatchObject({ code: "KEY_INACTIVE" });
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "revoked", generation: 2 });
      expect(keyActive(world.filename, ids.agent)).toBe(0);
      expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    } finally {
      world.close();
    }
  });

  it("blocks a new tid that reuses an inactive binding and allows a new principal", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "bind-old", taskId: "task-bind" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.revoke(taskRef)).status).toBe(204);
      const ids = await idsFor(world, token);
      world.store.setKeyActive(ids.binding, false);
      const continued = await world.register(await world.issue({ jti: "bind-new", taskId: "task-bind-new" }));
      expect(continued.status).toBe(403);
      expect(await continued.json()).toMatchObject({ code: "KEY_INACTIVE" });
      expect(keyActive(world.filename, ids.binding)).toBe(0);
      const freshPrincipal = await ed25519();
      const freshAgent = await ed25519();
      const created = await world.register(await mandate(world, freshPrincipal, freshAgent, "task-bind-fresh"));
      expect(created.status).toBe(201);
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "revoked", generation: 2 });
      expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    } finally {
      world.close();
    }
  });
});
