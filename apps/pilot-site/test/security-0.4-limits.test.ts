// Regression tests for the 2026-12-11 pilot review: request limit, nonce cap, attempt cap.
// docs/features/0.4.0-security.md conditions 20, 21, 23, and the first clause of 26. Each case reproduced a weakness in 0.3.0.
import { issueMandate } from "@task-mandate/core";
import { signRequest } from "@task-mandate/node";
import { describe, expect, it, vi } from "vitest";
import { createPilotApp } from "../src/app.js";
import { DEFAULT_RATE_LIMIT, memoryRateLimiter } from "../src/rate-limit.js";
import { type OpenPilotStoreOptions, openPilotStore, type PilotStore } from "../src/store/online-store.js";
import { AUTHORITY, createWorld, ed25519, HANDLER_SECRET, NOW, reservationJson, SESSION_SECRET, SITE, taskRefOf, type World } from "./fixture.js";
import { appOn, countRows, tempFile, throwsConfig } from "./prod-hardening-helpers.js";
import { ipv4, mgmt, type Person, person } from "./security-0.4-helpers.js";

const PROOF = `${SITE}/pilot/v1/audit/proof/0`;

describe("request limit under a flood (condition 20)", () => {
  it("sends a key that arrives at a full map to a finite shared bucket instead of refusing it", async () => {
    const limiter = memoryRateLimiter({ limit: 5, windowSec: 60, maxKeys: 2 });
    expect(await limiter.hit("a", NOW)).toBe(true);
    expect(await limiter.hit("b", NOW)).toBe(true);
    const firstNew = await limiter.hit("c", NOW);
    let allowed = firstNew ? 1 : 0;
    let refused = 0;
    for (let index = 0; index < 10_000; index += 1) {
      if (await limiter.hit(`new-${index}`, NOW)) allowed += 1;
      else refused += 1;
    }
    // The first unseen key is served. The shared bucket holds at least one normal window and is not unlimited.
    expect(firstNew).toBe(true);
    expect(allowed).toBeGreaterThanOrEqual(5);
    expect(refused).toBeGreaterThan(0);
    // A key that already has its own window is not charged for the overflow.
    expect(await limiter.hit("a", NOW)).toBe(true);
    expect(await limiter.hit("after-the-window", new Date(NOW.getTime() + 61_000))).toBe(true);
  });

  it("serves a new address after 4,096 other addresses filled the default key map", async () => {
    const world = await createWorld();
    try {
      for (let index = 0; index < DEFAULT_RATE_LIMIT.maxKeys; index += 1) {
        const response = await world.app.request(PROOF, { headers: { "cf-connecting-ip": ipv4(index) } });
        expect(response.status).toBe(401);
      }
      const late = await world.app.request(PROOF, { headers: { "cf-connecting-ip": "198.51.100.1" } });
      expect(late.status).toBe(401);
    } finally {
      world.close();
    }
  }, 60_000);

  it("keys the default limit by IPv6 /64, so 201 addresses of one prefix share one window", async () => {
    const world = await createWorld();
    try {
      const statuses: number[] = [];
      for (let index = 1; index <= DEFAULT_RATE_LIMIT.limit + 1; index += 1) statuses.push((await world.app.request(PROOF, { headers: { "cf-connecting-ip": `2001:db8:1:2::${index.toString(16)}` } })).status);
      expect(statuses.slice(0, DEFAULT_RATE_LIMIT.limit).every((status) => status === 401)).toBe(true);
      expect(statuses.at(-1)).toBe(429);
      const neighbor = await world.app.request(PROOF, { headers: { "cf-connecting-ip": "2001:db8:1:3::1" } });
      expect(neighbor.status).toBe(401);
    } finally {
      world.close();
    }
  });

  it("lets the authenticated owner revoke and look up through an anonymous flood, then refuses the agent", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "flood", taskId: "flood-task" });
      const setup = { "cf-connecting-ip": "198.51.100.7" };
      const taskRef = await taskRefOf(await world.app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: mgmt(world.session, setup), body: JSON.stringify({ consent: true, mandate: token }) }));
      expect((await world.app.request(`${SITE}/pilot/v1/tasks/${taskRef}/chunks`, { method: "POST", headers: mgmt(world.session, setup), body: JSON.stringify({ mandate: token }) })).status).toBe(204);
      const agentAddress = new Headers({ "cf-connecting-ip": "203.0.113.9" });
      expect((await world.reserve(await world.sign(token, reservationJson("before-flood")), agentAddress)).status).toBe(200);

      // Anonymous flood: fill the key map, spend the shared bucket, and spend the bucket of callers without an address.
      for (let index = 0; index < 20_000; index += 1) await world.app.request(PROOF, { headers: { "cf-connecting-ip": ipv4(index) } });
      for (let index = 0; index < DEFAULT_RATE_LIMIT.limit * 2; index += 1) await world.app.request(PROOF);

      const revoke = await world.app.request(`${SITE}/pilot/v1/tasks/${taskRef}/revoke`, { method: "POST", headers: mgmt(world.session, { "cf-connecting-ip": "198.51.100.77" }), body: "{}" });
      expect(revoke.status).toBe(204);
      const lookup = await world.app.request(`${SITE}/pilot/v1/tasks/${taskRef}`, { headers: mgmt(world.session, { "cf-connecting-ip": "198.51.100.78" }) });
      expect(lookup.status).toBe(200);
      expect(await lookup.json()).toMatchObject({ status: "revoked" });
      const withoutAddress = await world.app.request(`${SITE}/pilot/v1/tasks/${taskRef}`, { headers: mgmt(world.session) });
      expect(withoutAddress.status).toBe(200);

      const after = await world.reserve(await world.sign(token, reservationJson("after-revoke")), agentAddress);
      expect(after.status).toBe(403);
      expect(await after.json()).toMatchObject({ code: "TASK_REVOKED" });
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "revoked", confirmed: 1, pending: 0 });
      expect(world.store.seatRemaining("room-3", "S1")).toBe(3);
    } finally {
      world.close();
    }
  }, 120_000);
});

describe("authenticated management is not limited under the address key (condition 20)", () => {
  it("serves the owner when every address bucket is spent, and still refuses an anonymous caller", async () => {
    const world = await createWorld();
    // Stands for a flood of any size: the buckets of these addresses, and of callers without one, are already empty.
    const spent = new Set(["unknown", "198.51.100.77", "198.51.100.78"]);
    const app = appOn(world, { rateLimiter: { hit: async (key: string) => !spent.has(key) } });
    try {
      const token = await world.issue({ jti: "lane", taskId: "lane-task" });
      const taskRef = await taskRefOf(await app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: mgmt(world.session, { "cf-connecting-ip": "198.51.100.7" }), body: JSON.stringify({ consent: true, mandate: token }) }));
      for (const address of ["198.51.100.77", undefined]) {
        const anonymous = await app.request(`${SITE}/pilot/v1/tasks/${taskRef}`, { headers: address ? { "cf-connecting-ip": address } : {} });
        expect(anonymous.status).toBe(429);
        const forged = await app.request(`${SITE}/pilot/v1/tasks/${taskRef}`, { headers: { authorization: "Bearer v1.AAAA.BBBB", ...(address ? { "cf-connecting-ip": address } : {}) } });
        expect(forged.status).toBe(429);
      }
      const lookup = await app.request(`${SITE}/pilot/v1/tasks/${taskRef}`, { headers: mgmt(world.session, { "cf-connecting-ip": "198.51.100.77" }) });
      expect(lookup.status).toBe(200);
      const withoutAddress = await app.request(`${SITE}/pilot/v1/tasks/${taskRef}`, { headers: mgmt(world.session) });
      expect(withoutAddress.status).toBe(200);
      const revoke = await app.request(`${SITE}/pilot/v1/tasks/${taskRef}/revoke`, { method: "POST", headers: mgmt(world.session, { "cf-connecting-ip": "198.51.100.78" }), body: "{}" });
      expect(revoke.status).toBe(204);
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "revoked" });
    } finally {
      world.close();
    }
  });
});

describe("/v0/reserve is limited (condition 26)", () => {
  it("stops a signed v0 request before any signature check when the limiter refuses", async () => {
    const world = await createWorld();
    const deny = appOn(world, { rateLimiter: { hit: async () => false } });
    const principal = await ed25519();
    const agent = await ed25519();
    const mandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: SITE, task: { type: "anything" }, durationSec: 300, now: NOW });
    const request = await signRequest(new Request(`${SITE}/v0/reserve`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), { mandate, agentKey: agent.priv, now: NOW });
    const spy = vi.spyOn(crypto.subtle, "verify");
    try {
      const response = await deny.request(request);
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ code: "RATE_LIMITED" });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      world.close();
    }
  });

  it("returns 429 on the 201st request from one address with the default limiter", async () => {
    const world = await createWorld();
    try {
      const statuses: number[] = [];
      for (let index = 0; index <= DEFAULT_RATE_LIMIT.limit; index += 1) statuses.push((await world.app.request(`${SITE}/v0/reserve`, { method: "POST", headers: { "cf-connecting-ip": "203.0.113.50" } })).status);
      expect(statuses.slice(0, DEFAULT_RATE_LIMIT.limit).includes(429)).toBe(false);
      expect(statuses.at(-1)).toBe(429);
    } finally {
      world.close();
    }
  });
});

interface CapWorld {
  world: World;
  store: PilotStore;
  app: ReturnType<typeof createPilotApp>;
  attacker: Person;
  victim: Person;
  attackerToken: string;
  attackerRef: string;
  victimToken: string;
}

/** A store with a small site nonce cap, one 1-action task for the attacker, and one task for another person. No request limit. */
async function capWorld(maxNonces: number): Promise<CapWorld> {
  const world = await createWorld();
  const filename = world.filename;
  world.close();
  const store = openPilotStore(filename, { now: world.now, clockSkewSec: 30, auditKey: world.auditKey.priv, origin: SITE, authorityId: AUTHORITY, maxNonces });
  store.seedSeats("room-3", "S1", 4);
  const app = createPilotApp({ origin: SITE, authorityId: AUTHORITY, store, handlerSecret: HANDLER_SECRET, sessionSecret: SESSION_SECRET, allowTestAuth: true, auditKey: world.auditKey.priv, personIssuers: world.config.personIssuers, now: world.now, clockSkewSec: 30, rateLimiter: { hit: async () => true } });
  const attacker = await person(world, "attacker");
  const victim = await person(world, "victim");
  const attackerToken = await attacker.issue("attacker-task", "attacker-jti", 1);
  const victimToken = await victim.issue("victim-task", "victim-jti", 3);
  const register = async (who: Person, token: string) => {
    const taskRef = await taskRefOf(await app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: mgmt(who.session), body: JSON.stringify({ consent: true, mandate: token }) }));
    expect((await app.request(`${SITE}/pilot/v1/tasks/${taskRef}/chunks`, { method: "POST", headers: mgmt(who.session), body: JSON.stringify({ mandate: token }) })).status).toBe(204);
    return taskRef;
  };
  const attackerRef = await register(attacker, attackerToken);
  await register(victim, victimToken);
  return { world, store, app, attacker, victim, attackerToken, attackerRef, victimToken };
}

describe("nonce cap per task (condition 21)", () => {
  it("replays of one operation from a 1-action task do not close admission for another person", async () => {
    const cap = await capWorld(12);
    try {
      const first = await cap.app.request(await cap.attacker.sign(cap.attackerToken, reservationJson("same-op")));
      expect(first.status).toBe(200);
      for (let index = 0; index < 20; index += 1) await cap.app.request(await cap.attacker.sign(cap.attackerToken, reservationJson("same-op")));
      expect(cap.store.inspect(cap.attackerRef)).toMatchObject({ confirmed: 1, pending: 0 });
      const other = await cap.app.request(await cap.victim.sign(cap.victimToken, reservationJson("victim-op")));
      expect(other.status).toBe(200);
      expect(countRows(cap.world.filename, "SELECT COUNT(*) AS n FROM online_nonces")).toBeLessThanOrEqual(12);
    } finally {
      cap.store.close();
    }
  });

  it("new operations past the budget do not fill the site cap either", async () => {
    const cap = await capWorld(12);
    try {
      expect((await cap.app.request(await cap.attacker.sign(cap.attackerToken, reservationJson("op-0")))).status).toBe(200);
      for (let index = 1; index <= 20; index += 1) {
        const refused = await cap.app.request(await cap.attacker.sign(cap.attackerToken, reservationJson(`op-${index}`)));
        expect(refused.status).toBeGreaterThanOrEqual(400);
      }
      const other = await cap.app.request(await cap.victim.sign(cap.victimToken, reservationJson("victim-op")));
      expect(other.status).toBe(200);
    } finally {
      cap.store.close();
    }
  });

  it("rejects a per-task cap that is not below the site cap", () => {
    const opened: PilotStore[] = [];
    const open = (extra: Record<string, number>): PilotStore => {
      const store = openPilotStore(tempFile(), { allowEphemeralAuditKey: true, ...extra } as OpenPilotStoreOptions);
      opened.push(store);
      return store;
    };
    try {
      expect(open({ maxNonces: 10, maxNoncesPerTask: 9 })).toBeDefined();
      throwsConfig(() => open({ maxNonces: 10, maxNoncesPerTask: 10 }));
      throwsConfig(() => open({ maxNonces: 10, maxNoncesPerTask: 0 }));
      throwsConfig(() => open({ maxNonces: 10, maxNoncesPerTask: 1.5 }));
    } finally {
      for (const store of opened) store.close();
    }
  });
});

describe("attempt cap per task (condition 23)", () => {
  it("stops adding receipts and audit leaves at maxActions * 8 attempts on a sold-out slot", async () => {
    const world = await createWorld({ maxActions: 2, seats: 0 });
    try {
      const token = await world.issue({ jti: "attempts", taskId: "attempts-task" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      const first = await world.reserve(await world.sign(token, reservationJson("attempt-0")));
      const firstBody = (await first.json()) as { receiptId: string; status: string };
      expect(firstBody.status).toBe("aborted");
      let last = first;
      for (let index = 1; index < 40; index += 1) last = await world.reserve(await world.sign(token, reservationJson(`attempt-${index}`)));

      const seen = world.store.inspect(taskRef);
      const receipts = seen?.receipts.length ?? 0;
      expect(receipts).toBeGreaterThanOrEqual(2);
      expect(receipts).toBeLessThanOrEqual(2 * 8);
      expect(seen).toMatchObject({ pending: 0, confirmed: 0 });
      // One leaf for the registration, one per aborted attempt, none for a refused attempt.
      expect(countRows(world.filename, `SELECT COUNT(*) AS n FROM online_audit_log WHERE task_ref = '${taskRef}'`)).toBe(1 + receipts);
      expect(last.status).toBeGreaterThanOrEqual(400);
      expect(last.status).toBeLessThan(500);

      // An earlier operation still reads back its own receipt.
      const replay = await world.reserve(await world.sign(token, reservationJson("attempt-0")));
      expect(replay.status).toBeLessThan(300);
      expect(await replay.json()).toMatchObject({ receiptId: firstBody.receiptId, status: "aborted" });
      expect(world.store.inspect(taskRef)?.receipts.length).toBe(receipts);
    } finally {
      world.close();
    }
  }, 60_000);
});
