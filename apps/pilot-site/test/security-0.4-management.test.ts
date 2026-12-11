// Regression tests for the 2026-12-11 pilot review: key deactivation scope, pending receipts, store errors, secrets, logs, numeric bounds, replay proof.
// docs/features/0.4.0-security.md conditions 25 and 26. Each case reproduced a weakness in 0.3.0.
import { DatabaseSync } from "node:sqlite";
import { bindOwner, ONLINE_TASK, onlineKeyIds, openOnlineMandate, type SignedReceiptProof, verifyReceiptProof } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { mintTestSession } from "../src/auth/test-auth.js";
import type { PilotLogEntry } from "../src/log.js";
import { CONSTRAINTS, createWorld, HANDLER_SECRET, IDP, NOW, reservationJson, SESSION_SECRET, SITE, taskRefOf, type World } from "./fixture.js";
import { appOn, countRows, throwsConfig } from "./prod-hardening-helpers.js";
import { mgmt, person } from "./security-0.4-helpers.js";

async function keyIds(world: World, token: string) {
  const opened = await openOnlineMandate(token, [...CONSTRAINTS]);
  if (!opened.ok) throw new Error(opened.code);
  return onlineKeyIds(bindOwner(opened.mandate, IDP, world.ownerSub));
}

function deactivate(world: World, keyId: string, session: string): Promise<Response> {
  return Promise.resolve(world.app.request(`${SITE}/pilot/v1/keys/${encodeURIComponent(keyId)}/deactivate`, { method: "POST", headers: { authorization: `Bearer ${session}`, origin: SITE } }));
}

describe("key deactivation scope (condition 25)", () => {
  it("answers 404 to an issuer of another identity provider and leaves the key active", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "scope", taskId: "scope-task" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      const ids = await keyIds(world, token);
      const foreign = await mintTestSession(SESSION_SECRET, { kind: "issuer", iss: "https://other-idp.example", aud: SITE });
      expect((await world.read(taskRef, foreign)).status).toBe(404);
      for (const keyId of [ids.agent, ids.principal, ids.binding]) {
        const refused = await deactivate(world, keyId, foreign);
        expect(refused.status).toBe(404);
        expect(await refused.json()).toMatchObject({ code: "NOT_FOUND" });
      }
      expect(countRows(world.filename, "SELECT COUNT(*) AS n FROM online_keys WHERE active = 0")).toBe(0);
      expect((await world.reserve(await world.sign(token, reservationJson("scope-op")))).status).toBe(200);
    } finally {
      world.close();
    }
  });

  it("does not add a row for a key id that no task of the issuer uses", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "rows", taskId: "rows-task" });
      await taskRefOf(await world.register(token));
      const before = countRows(world.filename, "SELECT COUNT(*) AS n FROM online_keys");
      const foreign = await mintTestSession(SESSION_SECRET, { kind: "issuer", iss: "https://other-idp.example", aud: SITE });
      for (const session of [world.issuerSession, foreign]) {
        for (let index = 0; index < 5; index += 1) {
          const refused = await deactivate(world, `junk-${index}-${"x".repeat(200)}`, session);
          expect(refused.status).toBe(404);
        }
      }
      expect(countRows(world.filename, "SELECT COUNT(*) AS n FROM online_keys")).toBe(before);
    } finally {
      world.close();
    }
  });

  it("still lets the matching issuer deactivate a key that its own task uses", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "own", taskId: "own-task" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      const ids = await keyIds(world, token);
      expect((await deactivate(world, ids.agent, world.issuerSession)).status).toBe(204);
      const denied = await world.reserve(await world.sign(token, reservationJson("own-op")));
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ code: "KEY_INACTIVE" });
      // A second person under the same issuer is also in scope. A key of nobody's task is not.
      const other = await person(world, "second-person");
      const otherToken = await other.issue("other-task", "other-jti");
      await taskRefOf(await world.register(otherToken, other.session));
      const otherOpened = await openOnlineMandate(otherToken, [...CONSTRAINTS]);
      if (!otherOpened.ok) throw new Error(otherOpened.code);
      const otherIds = onlineKeyIds(bindOwner(otherOpened.mandate, IDP, other.ownerSub));
      expect((await deactivate(world, otherIds.principal, world.issuerSession)).status).toBe(204);
      expect((await deactivate(world, JSON.stringify(["agent", "nobody-uses-this-key"]), world.issuerSession)).status).toBe(404);
    } finally {
      world.close();
    }
  });
});

describe("pending receipt after the task ended (condition 26)", () => {
  it("is aborted by cleanup once, with its budget released and one audit leaf", async () => {
    const world = await createWorld({ maxActions: 1 });
    try {
      const token = await world.issue({ jti: "held", taskId: "held-task" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      const pending = await world.reserve(await world.sign(token, reservationJson("held-op")), new Headers({ "x-pilot-defer": HANDLER_SECRET }));
      expect(pending.status).toBe(202);
      const receiptId = ((await pending.json()) as { receiptId: string }).receiptId;

      // Nothing has expired yet: cleanup leaves the receipt alone.
      world.setNow(new Date(NOW.getTime() + 60_000));
      world.store.cleanup(30);
      expect(world.store.inspect(taskRef)).toMatchObject({ pending: 1, confirmed: 0 });

      // Three days later the task window (24 hours) and the chunk are over.
      world.setNow(new Date(NOW.getTime() + 3 * 86_400_000));
      world.store.cleanup(30);
      const seen = world.store.inspect(taskRef);
      expect(seen).toMatchObject({ pending: 0, confirmed: 0 });
      expect(seen?.receipts).toHaveLength(1);
      expect(seen?.receipts[0]).toMatchObject({ receiptId, status: "aborted" });
      expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
      const events = (): string[] => {
        const side = new DatabaseSync(world.filename);
        try {
          return (side.prepare("SELECT event FROM online_audit_log WHERE task_ref = ? ORDER BY task_seq").all(taskRef) as Array<{ event: string }>).map((row) => row.event);
        } finally {
          side.close();
        }
      };
      expect(events()).toEqual(["task.registered", "reservation.aborted"]);
      world.store.cleanup(30);
      expect(events()).toEqual(["task.registered", "reservation.aborted"]);
      const late = await world.commit(receiptId);
      expect(await late.json()).toMatchObject({ receiptId, status: "aborted" });
    } finally {
      world.close();
    }
  });
});

describe("store failure (condition 26)", () => {
  it("answers any other store error with the profile's 503 JSON, not plain text", async () => {
    const world = await createWorld();
    const side = new DatabaseSync(world.filename);
    try {
      const token = await world.issue({ jti: "dropped", taskId: "dropped-task" });
      const taskRef = await taskRefOf(await world.register(token));
      side.exec("DROP TABLE online_journal");
      const revoke = await world.revoke(taskRef);
      expect(revoke.status).toBe(503);
      expect(revoke.headers.get("content-type") ?? "").toContain("application/json");
      expect(await revoke.json()).toMatchObject({ version: 1, code: "STATUS_UNAVAILABLE" });
    } finally {
      side.close();
      world.close();
    }
  });

  it("answers a revoke under a held write lock with the profile's 503 JSON", async () => {
    const world = await createWorld();
    const side = new DatabaseSync(world.filename);
    try {
      const token = await world.issue({ jti: "locked", taskId: "locked-task" });
      const taskRef = await taskRefOf(await world.register(token));
      side.exec("BEGIN IMMEDIATE");
      const revoke = await world.revoke(taskRef);
      side.exec("ROLLBACK");
      expect(revoke.status).toBe(503);
      expect(revoke.headers.get("content-type") ?? "").toContain("application/json");
      const body = (await revoke.json()) as { version: number; code: string; request_id: string };
      expect(body).toMatchObject({ version: 1, code: "STATUS_UNAVAILABLE" });
      expect(typeof body.request_id).toBe("string");
      expect(body.request_id).not.toBe("");
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "active" });
      // The lock is gone: the same revoke now commits.
      expect((await world.revoke(taskRef)).status).toBe(204);
    } finally {
      side.close();
      world.close();
    }
  }, 30_000);
});

describe("short secrets (condition 26)", () => {
  it("treats a handler or session secret under 32 characters as CONFIG_INVALID", async () => {
    const world = await createWorld();
    try {
      expect(appOn(world, { handlerSecret: "h".repeat(32), sessionSecret: "s".repeat(32) })).toBeDefined();
      expect(appOn(world, { handlerSecret: "h".repeat(32), sessionSecret: undefined, allowTestAuth: false })).toBeDefined();
      throwsConfig(() => appOn(world, { handlerSecret: "h".repeat(31) }));
      throwsConfig(() => appOn(world, { handlerSecret: "x" }));
      throwsConfig(() => appOn(world, { sessionSecret: "s".repeat(31) }));
    } finally {
      world.close();
    }
  });
});

describe("log path (condition 26)", () => {
  it("records the route pattern, so a key id, task number, or receipt id never reaches onLog", async () => {
    const world = await createWorld();
    const logs: PilotLogEntry[] = [];
    const app = appOn(world, { onLog: (entry) => logs.push(entry) });
    try {
      const token = await world.issue({ jti: "log", taskId: "log-task" });
      const taskRef = await taskRefOf(await app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: mgmt(world.session), body: JSON.stringify({ consent: true, mandate: token }) }));
      const ids = await keyIds(world, token);
      await app.request(`${SITE}/pilot/v1/tasks/${taskRef}/chunks`, { method: "POST", headers: mgmt(world.session), body: JSON.stringify({ mandate: token }) });
      await app.request(`${SITE}/pilot/v1/tasks/${taskRef}`, { headers: mgmt(world.session) });
      await app.request(`${SITE}/pilot/v1/audit/proof/0`, { headers: mgmt(world.session) });
      await app.request(`${SITE}/pilot/v1/reservations/some-receipt-id/commit`, { method: "POST", headers: { "x-pilot-handler": HANDLER_SECRET } });
      await app.request(`${SITE}/pilot/v1/tasks/${taskRef}/revoke`, { method: "POST", headers: mgmt(world.session), body: "{}" });
      await app.request(`${SITE}/pilot/v1/keys/${encodeURIComponent(ids.binding)}/deactivate`, { method: "POST", headers: { authorization: `Bearer ${world.issuerSession}`, origin: SITE } });

      expect(logs.map((entry) => entry.path)).toEqual(["/pilot/v1/tasks", "/pilot/v1/tasks/:taskRef/chunks", "/pilot/v1/tasks/:taskRef", "/pilot/v1/audit/proof/:leafIndex", "/pilot/v1/reservations/:receiptId/commit", "/pilot/v1/tasks/:taskRef/revoke", "/pilot/v1/keys/:keyId/deactivate"]);
      const serialized = decodeURIComponent(JSON.stringify(logs));
      expect(serialized).not.toContain(world.ownerSub);
      expect(serialized).not.toContain(taskRef);
      expect(serialized).not.toContain("some-receipt-id");
    } finally {
      world.close();
    }
  });
});

describe("numeric bounds (condition 26)", () => {
  it("refuses maxActions or seats above 1,000,000 or outside the safe integers, and leaves no rows", async () => {
    const world = await createWorld();
    try {
      const rows = () => ["online_tasks", "online_budget", "online_keys", "online_chunks", "online_audit_log"].map((table) => countRows(world.filename, `SELECT COUNT(*) AS n FROM ${table}`));
      const before = rows();
      const tokens: Array<[string, string]> = [];
      for (const maxActions of [1_000_001, 2 ** 31, 2 ** 53 + 2, 1e300]) tokens.push([`maxActions ${maxActions}`, await world.issue({ jti: `m-${maxActions}`, taskId: `m-${maxActions}`, limits: { maxActions } })]);
      for (const seats of [1_000_001, 2 ** 31, 2 ** 53 + 2, 1e300]) tokens.push([`seats ${seats}`, await world.issue({ jti: `s-${seats}`, taskId: `s-${seats}`, task: { type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats } } })]);
      for (const [name, token] of tokens) {
        const response = await world.register(token);
        expect(response.status, name).toBeGreaterThanOrEqual(400);
        expect(response.status, name).toBeLessThan(500);
        expect(((await response.json()) as { code?: string }).code, name).toBe("MANDATE_MALFORMED");
      }
      expect(rows()).toEqual(before);

      // The bound itself is accepted, and the site keeps working.
      const edge = await world.issue({ jti: "edge", taskId: "edge", limits: { maxActions: 1_000_000 }, task: { type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats: 1_000_000 } } });
      expect((await world.register(edge)).status).toBe(201);
      const normal = await world.issue({ jti: "normal", taskId: "normal" });
      const taskRef = await taskRefOf(await world.register(normal));
      expect((await world.chunk(taskRef, normal)).status).toBe(204);
      const reserved = (await (await world.reserve(await world.sign(normal, reservationJson("normal-op")))).json()) as { status: string; proof: SignedReceiptProof };
      expect(reserved.status).toBe("confirmed");
      expect(await verifyReceiptProof(reserved.proof, world.store.auditPublicKeys())).toBe(true);
    } finally {
      world.close();
    }
  });
});

describe("idempotent replay (condition 26)", () => {
  it("returns the signed proof again for a reservation that is already confirmed", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "replay", taskId: "replay-task" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      const first = (await (await world.reserve(await world.sign(token, reservationJson("replay-op")))).json()) as { receiptId: string; status: string; proof?: SignedReceiptProof };
      const again = await world.reserve(await world.sign(token, reservationJson("replay-op")));
      expect(again.status).toBe(200);
      const second = (await again.json()) as { receiptId: string; status: string; proof?: SignedReceiptProof };
      expect(second).toMatchObject({ receiptId: first.receiptId, status: "confirmed" });
      expect(second.proof?.entry.body).toMatchObject({ receiptId: first.receiptId, event: "reservation.confirmed" });
      expect(second.proof !== undefined && (await verifyReceiptProof(second.proof, world.store.auditPublicKeys()))).toBe(true);
      expect(world.store.inspect(taskRef)).toMatchObject({ confirmed: 1, pending: 0 });
    } finally {
      world.close();
    }
  });
});
