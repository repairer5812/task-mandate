import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runInThisContext } from "node:vm";
import { bindOwner, onlineKeyIds, openOnlineMandate, PROFILE, type SignedAuditEntry, type SignedReceiptProof, type SignedTreeHead, TaskMandateError, thumbprint, verifyAuditConsistency, verifyReceiptProof, verifySignedTreeHead, verifyTaskAuditChain } from "@task-mandate/core";
import type { ExternalActorResolver } from "@task-mandate/hono";
import { describe, expect, it, vi } from "vitest";
import { createPilotApp, type PilotAppOptions } from "../src/app.js";
import { mintTestSession } from "../src/auth/test-auth.js";
import type { PilotLogEntry } from "../src/log.js";
import { ownerPage } from "../src/page.js";
import { DEFAULT_RATE_LIMIT, memoryRateLimiter } from "../src/rate-limit.js";
import { createAuditSigner, createEphemeralAuditSigner } from "../src/store/audit.js";
import { openPilotStore, restorePilotFile } from "../src/store/online-store.js";
import { AUTHORITY, CONSTRAINTS, createWorld, ed25519, HANDLER_SECRET, IDP, NOW, PERSON_SECRET, reservationJson, SESSION_SECRET, SITE, taskRefOf, type World } from "./fixture.js";

function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), "pilot-p0-")), "state.sqlite");
}

function throwsConfig(run: () => unknown): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TaskMandateError);
  expect((caught as TaskMandateError).code).toBe("CONFIG_INVALID");
}

function countRows(filename: string, sql: string): number {
  const db = new DatabaseSync(filename);
  try {
    const row = db.prepare(sql).get() as { n: number | bigint } | undefined;
    return row ? Number(row.n) : 0;
  } finally {
    db.close();
  }
}

function appOn(world: World, over: Partial<PilotAppOptions> = {}) {
  return createPilotApp({ origin: SITE, authorityId: AUTHORITY, store: world.store, handlerSecret: HANDLER_SECRET, sessionSecret: SESSION_SECRET, allowTestAuth: true, auditKey: world.auditKey.priv, personIssuers: world.config.personIssuers, now: world.now, clockSkewSec: 30, ...over });
}

async function confirmed(world: World, operationId: string): Promise<{ taskRef: string; receiptId: string; proof: SignedReceiptProof }> {
  const token = await world.issue({ jti: `jti-${operationId}`, taskId: `task-${operationId}` });
  const taskRef = await taskRefOf(await world.register(token));
  expect((await world.chunk(taskRef, token)).status).toBe(204);
  const reserved = await world.reserve(await world.sign(token, reservationJson(operationId)));
  expect(reserved.status).toBe(200);
  const body = (await reserved.json()) as { receiptId: string; proof: SignedReceiptProof };
  return { taskRef, receiptId: body.receiptId, proof: body.proof };
}

describe("production config fails closed", () => {
  it("rejects a missing, invalid, ephemeral, or mismatched audit key and split secrets", async () => {
    const key = await ed25519();
    const other = await ed25519();
    throwsConfig(() => createAuditSigner());
    throwsConfig(() => createAuditSigner({ kty: "OKP", crv: "Ed25519", x: "AA", d: "BB" }));
    throwsConfig(() => openPilotStore(tempFile()));
    throwsConfig(() => openPilotStore(tempFile(), { maxNonces: 0, auditKey: key.priv }));
    throwsConfig(() => openPilotStore(tempFile(), { maxNonces: 1.5, auditKey: key.priv }));
    throwsConfig(() => memoryRateLimiter({ limit: 0, windowSec: 60, maxKeys: 1 }));

    const explicit = openPilotStore(tempFile(), { auditKey: key.priv, origin: SITE, authorityId: AUTHORITY });
    const ephemeral = openPilotStore(tempFile(), { allowEphemeralAuditKey: true, origin: SITE, authorityId: AUTHORITY });
    try {
      expect(explicit.ephemeralAuditKey).toBe(false);
      expect(ephemeral.ephemeralAuditKey).toBe(true);
      expect(createEphemeralAuditSigner().keyId).not.toBe(explicit.auditKeyId);
      const base = { origin: SITE, authorityId: AUTHORITY, personIssuers: [] as PilotAppOptions["personIssuers"], handlerSecret: "handler-secret-value" };
      throwsConfig(() => createPilotApp({ ...base, store: explicit, handlerSecret: "" }));
      throwsConfig(() => createPilotApp({ ...base, store: explicit, sessionSecret: "" }));
      throwsConfig(() => createPilotApp({ ...base, store: explicit, sessionSecret: base.handlerSecret }));
      throwsConfig(() => createPilotApp({ ...base, store: explicit, allowTestAuth: true }));
      throwsConfig(() => createPilotApp({ ...base, store: explicit, auditKey: other.priv }));
      throwsConfig(() => createPilotApp({ ...base, store: ephemeral }));
      throwsConfig(() => createPilotApp({ ...base, store: explicit, cleanupIntervalSec: 0 }));
      const before = explicit.auditKeyId;
      throwsConfig(() => explicit.rotateAuditKey({ kty: "OKP" }));
      expect(explicit.auditKeyId).toBe(before);
      expect(explicit.auditPublicKeys()).toHaveLength(1);
      const allowed = createPilotApp({ ...base, store: ephemeral, allowEphemeralAuditKey: true });
      expect(typeof allowed.cleanup).toBe("function");
      const matched = createPilotApp({ ...base, store: explicit, auditKey: key.priv, sessionSecret: "session-secret-value" });
      expect(matched).toBeDefined();
    } finally {
      explicit.close();
      ephemeral.close();
    }
  });
});

describe("audit key ring", () => {
  it("keeps older keys, verifies a mixed chain, and publishes them on discovery and audit routes", async () => {
    const world = await createWorld({ maxActions: 4 });
    try {
      const first = await confirmed(world, "ring-1");
      const headBefore = world.store.readTreeHead({ origin: SITE, authorityId: AUTHORITY });
      if (!headBefore.ok) throw new Error(headBefore.code);
      expect(await verifySignedTreeHead(headBefore.value.treeHead, world.store.auditPublicKeys())).toBe(true);

      const next = await ed25519();
      world.setNow(new Date(NOW.getTime() + 5_000));
      world.store.rotateAuditKey(next.priv);
      expect(world.store.auditKeyId).toBe(await thumbprint(next.pub));
      expect(world.store.ephemeralAuditKey).toBe(false);
      expect((await world.revoke(first.taskRef)).status).toBe(204);

      const keys = world.store.auditPublicKeys();
      expect(keys.map((item) => item.x)).toEqual([world.auditKey.pub.x, next.pub.x]);
      const viewed = (await (await world.read(first.taskRef)).json()) as { audit: SignedAuditEntry[]; treeHead: SignedTreeHead; auditPublicKeys: JsonWebKey[] };
      expect(viewed.audit[0]?.keyId).toBe(await thumbprint(world.auditKey.pub));
      expect(viewed.audit.at(-1)?.keyId).toBe(await thumbprint(next.pub));
      expect(new Set(viewed.audit.map((entry) => entry.keyId)).size).toBe(2);
      expect(viewed.treeHead.keyId).toBe(await thumbprint(next.pub));
      expect(await verifyTaskAuditChain(viewed.audit, keys, { origin: SITE, authorityId: AUTHORITY, taskRef: first.taskRef })).toBe(true);
      expect(await verifyTaskAuditChain(viewed.audit, world.auditKey.pub, { origin: SITE, authorityId: AUTHORITY, taskRef: first.taskRef })).toBe(false);
      expect(await verifySignedTreeHead(viewed.treeHead, keys)).toBe(true);

      const consistency = (await (await world.app.request(`${SITE}/pilot/v1/audit/consistency?from=${headBefore.value.treeHead.treeSize}`)).json()) as { proof: string[]; treeHead: SignedTreeHead; auditPublicKeys: JsonWebKey[] };
      expect(await verifyAuditConsistency(headBefore.value.treeHead, consistency.treeHead, consistency.proof, keys)).toBe(true);
      expect(consistency.auditPublicKeys).toEqual(keys);

      const leaf = viewed.audit[0]?.body.leafIndex;
      const proof = (await (await world.app.request(`${SITE}/pilot/v1/audit/proof/${leaf}`, { headers: { authorization: `Bearer ${world.session}`, origin: SITE } })).json()) as SignedReceiptProof & { auditPublicKeys: JsonWebKey[] };
      expect(proof.auditPublicKeys).toEqual(keys);
      expect(await verifyReceiptProof(proof, keys)).toBe(true);
      const head = (await (await world.app.request(`${SITE}/pilot/v1/audit/head`)).json()) as { auditPublicKeys: JsonWebKey[]; treeHead: SignedTreeHead };
      expect(head.auditPublicKeys).toEqual(keys);
      const discovery = (await (await world.app.request(`${SITE}/.well-known/task-mandate`)).json()) as { auditPublicKeys: JsonWebKey[] };
      expect(discovery.auditPublicKeys).toEqual(keys);

      const filename = world.filename;
      const clock = world.now;
      world.close();
      const reopened = openPilotStore(filename, { now: clock, clockSkewSec: 30, auditKey: next.priv, origin: SITE, authorityId: AUTHORITY });
      try {
        expect(reopened.auditPublicKeys().map((item) => item.x)).toEqual([world.auditKey.pub.x, next.pub.x]);
        expect(reopened.auditKeyId).toBe(await thumbprint(next.pub));
        const raw = new DatabaseSync(filename);
        try {
          const rows = raw.prepare("SELECT key_id, active FROM online_audit_keys ORDER BY created_at ASC, key_id ASC").all() as Array<{ key_id: string; active: number | bigint }>;
          expect(rows.map((row) => [row.key_id, Number(row.active)])).toEqual([
            [await thumbprint(world.auditKey.pub), 0],
            [await thumbprint(next.pub), 1],
          ]);
        } finally {
          raw.close();
        }
      } finally {
        reopened.close();
      }
    } finally {
      try {
        world.close();
      } catch {
        // The reopen path already closed this store.
      }
    }
  });
});

describe("rate limit before cryptography", () => {
  it("stops a signed reservation and a management post before verify, and the default bucket returns 429", async () => {
    const world = await createWorld();
    const deny = appOn(world, {
      rateLimiter: {
        async hit() {
          return false;
        },
      },
    });
    const token = await world.issue({ jti: "rate-1", taskId: "rate-task" });
    const signed = await world.sign(token, reservationJson("rate-op"));
    const spy = vi.spyOn(crypto.subtle, "verify");
    try {
      const reserved = await deny.request(signed);
      expect(reserved.status).toBe(429);
      expect(await reserved.json()).toMatchObject({ code: "RATE_LIMITED" });
      expect(spy).not.toHaveBeenCalled();
      const managed = await deny.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: JSON.stringify({ consent: true, mandate: token }) });
      expect(managed.status).toBe(429);
      expect(await managed.json()).toMatchObject({ code: "RATE_LIMITED" });
      const committed = await deny.request(`${SITE}/pilot/v1/reservations/missing/commit`, { method: "POST", headers: { "x-pilot-handler": "wrong", origin: "https://evil.example" } });
      expect(committed.status).toBe(429);
      const head = await deny.request(`${SITE}/pilot/v1/audit/head`);
      expect(head.status).toBe(429);
      const proof = await deny.request(`${SITE}/pilot/v1/audit/proof/0`);
      expect(proof.status).toBe(429);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    const narrow = appOn(world, { rateLimiter: memoryRateLimiter({ limit: 5, windowSec: 60, maxKeys: 1 }) });
    const firstIp = await narrow.request(`${SITE}/pilot/v1/audit/head`, { headers: { "cf-connecting-ip": "203.0.113.10" } });
    expect(firstIp.status).toBe(200);
    const secondIp = await narrow.request(`${SITE}/pilot/v1/audit/consistency?from=0`, { headers: { "cf-connecting-ip": "203.0.113.11" } });
    expect(secondIp.status).toBe(429);
    expect(await secondIp.json()).toMatchObject({ code: "RATE_LIMITED" });

    const fresh = await createWorld();
    try {
      let last = 200;
      for (let index = 0; index < DEFAULT_RATE_LIMIT.limit + 1; index += 1) {
        const response = await fresh.app.request(`${SITE}/pilot/v1/audit/head`);
        last = response.status;
        if (index < DEFAULT_RATE_LIMIT.limit) expect(response.status).toBe(200);
      }
      expect(last).toBe(429);
    } finally {
      fresh.close();
      world.close();
    }
  }, 30_000);
});

describe("receipt index, leaf cache, and nonce cap", () => {
  it("looks up receipt proofs by receipt_id and refreshes a tampered last leaf", async () => {
    const world = await createWorld({ maxActions: 4, seats: 4 });
    try {
      const left = await confirmed(world, "receipt-a");
      const right = await confirmed(world, "receipt-b");
      expect(left.proof.entry.body.receiptId).toBe(left.receiptId);
      expect(right.proof.entry.body.receiptId).toBe(right.receiptId);
      expect(await verifyReceiptProof(left.proof, world.store.auditPublicKeys())).toBe(true);
      expect(await verifyReceiptProof(right.proof, world.store.auditPublicKeys())).toBe(true);

      const db = new DatabaseSync(world.filename);
      let plan = "";
      try {
        const rows = db.prepare("EXPLAIN QUERY PLAN SELECT body_json, leaf_hash, key_id, signature FROM online_audit_log WHERE receipt_id = ? AND event = ? LIMIT 1").all(left.receiptId, "reservation.confirmed");
        plan = JSON.stringify(rows);
      } finally {
        db.close();
      }
      expect(plan).toContain("idx_online_audit_receipt");

      const before = world.store.readTreeHead({ origin: SITE, authorityId: AUTHORITY });
      if (!before.ok) throw new Error(before.code);
      const snapshot = world.store.snapshot();
      const size = before.value.treeHead.treeSize;
      const writer = new DatabaseSync(world.filename);
      try {
        writer.prepare("UPDATE online_audit_log SET leaf_hash = ? WHERE leaf_index = (SELECT MAX(leaf_index) FROM online_audit_log)").run("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
      } finally {
        writer.close();
      }
      const after = world.store.readTreeHead({ origin: SITE, authorityId: AUTHORITY });
      if (!after.ok) throw new Error(after.code);
      expect(after.value.treeHead.rootHash).not.toBe(before.value.treeHead.rootHash);
      const tampered = world.store.readReceiptProof(right.receiptId, "confirmed");
      if (!tampered.ok) throw new Error(tampered.code);
      expect(await verifyReceiptProof(tampered.value, world.store.auditPublicKeys())).toBe(false);

      expect((await world.revoke(left.taskRef)).status).toBe(204);
      const filename = world.filename;
      world.close();
      restorePilotFile(filename, snapshot);
      const restored = openPilotStore(filename, { now: world.now, clockSkewSec: 30, auditKey: world.auditKey.priv, origin: SITE, authorityId: AUTHORITY });
      try {
        const proof = restored.readReceiptProof(left.receiptId, "confirmed");
        if (!proof.ok) throw new Error(proof.code);
        expect(proof.value.treeHead.treeSize).toBe(size);
        expect(proof.value.entry.body.receiptId).toBe(left.receiptId);
        expect(await verifyReceiptProof(proof.value, restored.auditPublicKeys())).toBe(true);
      } finally {
        restored.close();
      }
    } finally {
      try {
        world.close();
      } catch {
        // The restore path already closed this store.
      }
    }
  });

  it("refuses a new nonce at maxNonces and lets app.cleanup free an expired batch", async () => {
    const world = await createWorld({ maxActions: 5, seats: 4 });
    const filename = world.filename;
    world.close();
    const store = openPilotStore(filename, { now: world.now, clockSkewSec: 30, auditKey: world.auditKey.priv, origin: SITE, authorityId: AUTHORITY, maxNonces: 2 });
    store.seedSeats("room-3", "S1", 4);
    const app = createPilotApp({ origin: SITE, authorityId: AUTHORITY, store, handlerSecret: HANDLER_SECRET, sessionSecret: SESSION_SECRET, allowTestAuth: true, auditKey: world.auditKey.priv, personIssuers: world.config.personIssuers, now: world.now, clockSkewSec: 30 });
    try {
      const token = await world.issue({ jti: "nonce-cap", taskId: "nonce-task" });
      const created = await app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE, "content-type": "application/json" }, body: JSON.stringify({ consent: true, mandate: token }) });
      const taskRef = await taskRefOf(created);
      expect((await app.request(`${SITE}/pilot/v1/tasks/${taskRef}/chunks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE, "content-type": "application/json" }, body: JSON.stringify({ mandate: token }) })).status).toBe(204);
      const admit = async (operationId: string) => app.request(await world.sign(token, reservationJson(operationId)));
      expect((await admit("nonce-1")).status).toBe(200);
      expect((await admit("nonce-2")).status).toBe(200);
      const blocked = await admit("nonce-3");
      expect(blocked.status).toBe(503);
      expect(await blocked.json()).toMatchObject({ code: "STATUS_UNAVAILABLE" });
      expect(countRows(filename, "SELECT COUNT(*) AS n FROM online_nonces")).toBe(2);

      world.setNow(new Date(NOW.getTime() + 601_000));
      app.cleanup();
      expect(countRows(filename, "SELECT COUNT(*) AS n FROM online_nonces")).toBe(0);
      expect((await admit("nonce-3")).status).toBe(200);

      const side = new DatabaseSync(filename);
      try {
        side.prepare("INSERT INTO online_nonces (nonce, expires_at) VALUES (?, ?)").run("expired-a", 1);
        side.prepare("INSERT INTO online_nonces (nonce, expires_at) VALUES (?, ?)").run("expired-b", 1);
      } finally {
        side.close();
      }
      store.cleanup(30, 10, 1);
      expect(countRows(filename, "SELECT COUNT(*) AS n FROM online_nonces WHERE expires_at <= 10")).toBe(1);
      app.cleanup(10);
      expect(countRows(filename, "SELECT COUNT(*) AS n FROM online_nonces WHERE expires_at <= 10")).toBe(0);

      const short = await world.issue({ jti: "short-chunk", taskId: "short-task", durationSec: 60 });
      const shortCreated = await app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE, "content-type": "application/json" }, body: JSON.stringify({ consent: true, mandate: short }) });
      const shortRef = await taskRefOf(shortCreated);
      expect((await app.request(`${SITE}/pilot/v1/tasks/${shortRef}/chunks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE, "content-type": "application/json" }, body: JSON.stringify({ mandate: short }) })).status).toBe(204);
      world.setNow(new Date(world.now().getTime() + 120_000));
      app.cleanup();
      expect(countRows(filename, `SELECT COUNT(*) AS n FROM online_chunks WHERE exp + 30 <= ${Math.floor(world.now().getTime() / 1000)}`)).toBe(0);
    } finally {
      store.close();
    }
  });
});

describe("key deactivation and handler origin", () => {
  it("lets only the site issuer deactivate a key and rejects a foreign commit origin", async () => {
    const world = await createWorld();
    try {
      const pendingToken = await world.issue({ jti: "commit-origin", taskId: "commit-task" });
      const pendingRef = await taskRefOf(await world.register(pendingToken));
      expect((await world.chunk(pendingRef, pendingToken)).status).toBe(204);
      const pending = await world.reserve(await world.sign(pendingToken, reservationJson("commit-origin")), new Headers({ "x-pilot-defer": HANDLER_SECRET }));
      const receiptId = ((await pending.json()) as { receiptId: string }).receiptId;
      const foreign = await world.app.request(`${SITE}/pilot/v1/reservations/${receiptId}/commit`, { method: "POST", headers: { "x-pilot-handler": HANDLER_SECRET, origin: "https://evil.example" } });
      expect(foreign.status).toBe(401);
      const swapped = await world.app.request(`${SITE}/pilot/v1/reservations/${receiptId}/commit`, { method: "POST", headers: { "x-pilot-handler": SESSION_SECRET } });
      expect(swapped.status).toBe(401);
      const committed = await world.commit(receiptId);
      expect(committed.status).toBe(200);

      const token = await world.issue({ jti: "deactivate", taskId: "deactivate-task" });
      const taskRef = await taskRefOf(await world.register(token));
      const opened = await openOnlineMandate(token, [...CONSTRAINTS]);
      if (!opened.ok) throw new Error(opened.code);
      const keyId = onlineKeyIds(bindOwner(opened.mandate, IDP, world.ownerSub)).principal;
      const deactivate = (auth?: string, origin?: string) => world.app.request(`${SITE}/pilot/v1/keys/${encodeURIComponent(keyId)}/deactivate`, { method: "POST", headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(origin ? { origin } : {}) } });

      expect((await deactivate(world.session, SITE)).status).toBe(401);
      const wrongAud = await mintTestSession(SESSION_SECRET, { kind: "issuer", iss: IDP, aud: "https://other.example" });
      expect((await deactivate(wrongAud, SITE)).status).toBe(401);
      expect((await deactivate(world.issuerSession, "https://evil.example")).status).toBe(401);
      expect((await world.app.request(`${SITE}/pilot/v1/keys/${encodeURIComponent(keyId)}/deactivate`, { method: "POST", headers: { [PROFILE.header]: token, origin: SITE } })).status).toBe(401);
      expect(countRows(world.filename, `SELECT COUNT(*) AS n FROM online_keys WHERE key_id = '${keyId.replaceAll("'", "''")}' AND active = 0`)).toBe(0);

      const denied = appOn(world, {
        rateLimiter: {
          async hit() {
            return false;
          },
        },
        allowTestAuth: false,
        sessionSecret: undefined,
      });
      const limited = await denied.request(`${SITE}/pilot/v1/keys/${encodeURIComponent(keyId)}/deactivate`, { method: "POST", headers: { authorization: `Bearer ${world.issuerSession}`, origin: "https://evil.example" } });
      expect(limited.status).toBe(429);

      const closed = appOn(world, {
        allowTestAuth: false,
        sessionSecret: undefined,
        resolveActor: (async (request) => {
          if (request.headers.get("x-test-actor") === "issuer") return { kind: "issuer", iss: IDP, aud: SITE };
          if (request.headers.get("x-test-actor") === "owner") return { kind: "owner", iss: IDP, sub: world.ownerSub };
          return undefined;
        }) satisfies ExternalActorResolver,
      });
      const minted = await closed.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE, "content-type": "application/json" }, body: JSON.stringify({ consent: true, mandate: token }) });
      expect(minted.status).toBe(401);
      expect(await minted.json()).toMatchObject({ code: "AUTH_REQUIRED" });
      const ownerActor = await closed.request(`${SITE}/pilot/v1/keys/${encodeURIComponent(keyId)}/deactivate`, { method: "POST", headers: { "x-test-actor": "owner", origin: SITE } });
      expect(ownerActor.status).toBe(401);
      const issuerActor = await closed.request(`${SITE}/pilot/v1/keys/${encodeURIComponent(keyId)}/deactivate`, { method: "POST", headers: { "x-test-actor": "issuer", origin: SITE } });
      expect(issuerActor.status).toBe(204);
      expect(countRows(world.filename, `SELECT COUNT(*) AS n FROM online_keys WHERE key_id = '${keyId.replaceAll("'", "''")}' AND active = 0`)).toBe(1);

      const again = await world.issue({ jti: "after-deactivate", taskId: "after-deactivate" });
      const blocked = await world.register(again);
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toMatchObject({ code: "KEY_INACTIVE" });
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "active" });
    } finally {
      world.close();
    }
  });
});

describe("CSP, structured logs, and the pinned owner page", () => {
  it("sends a nonce CSP and logs every pilot route without secrets or query strings", async () => {
    const logs: PilotLogEntry[] = [];
    const world = await createWorld();
    const app = appOn(world, { onLog: (entry) => logs.push(entry) });
    try {
      const page = await app.request(`${SITE}/pilot`);
      const html = await page.text();
      const csp = page.headers.get("content-security-policy");
      const nonce = html.match(/<script nonce="([^"]+)">/)?.[1];
      expect(nonce).toBeTruthy();
      expect(csp).toBe(`default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`);
      expect(html).toContain(`<style nonce="${nonce}">`);
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(ownerPage()).not.toContain("nonce=");
      const second = await app.request(`${SITE}/pilot`);
      const secondNonce = (await second.text()).match(/<script nonce="([^"]+)">/)?.[1];
      expect(secondNonce).not.toBe(nonce);

      const leak = "query-secret-value";
      const missing = await app.request(`${SITE}/pilot/v1/tasks/missing-task?leak=${leak}&session=${SESSION_SECRET}&handler=${HANDLER_SECRET}`, { headers: { authorization: `Bearer ${world.session}` } });
      const body = (await missing.json()) as { request_id: string; code: string };
      const entry = logs.find((item) => item.path === "/pilot/v1/tasks/missing-task");
      expect(entry).toMatchObject({ requestId: body.request_id, method: "GET", path: "/pilot/v1/tasks/missing-task", status: missing.status, code: body.code });
      expect(entry?.path.includes("?")).toBe(false);
      const serialized = JSON.stringify(logs);
      expect(serialized).not.toContain(leak);
      expect(serialized).not.toContain(SESSION_SECRET);
      expect(serialized).not.toContain(HANDLER_SECRET);
      expect(serialized).not.toContain(PERSON_SECRET);
      expect(logs.length).toBe(3);
    } finally {
      world.close();
    }
  });

  it("pins the first verified keys and refuses rollback, a bad consistency proof, and a new key", async () => {
    const world = await createWorld();
    const dom = installDocument();
    try {
      const token = await world.issue({ jti: "pin", taskId: "pin-task" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      expect((await world.reserve(await world.sign(token, reservationJson("pin-op")))).status).toBe(200);
      const client = startOwnerClient(world.app, dom, taskRef, world.session);

      client.mode = "invalid";
      await client.lookup();
      expect(client.status()).toBe("감사 증명 불일치");

      client.mode = "live";
      await client.lookup();
      expect(client.live()).toBe("예약 확정 1건");
      expect(client.status().startsWith("감사 증명 확인됨")).toBe(true);
      const pinnedStatus = client.status();

      client.mode = "split";
      await client.lookup();
      expect(client.status()).toBe("감사 키 변경 또는 트리 축소 의심");

      client.mode = "live";
      await client.lookup();
      expect(client.status()).toBe(pinnedStatus);
      const consistencyBefore = client.consistencyHits;

      expect((await world.revoke(taskRef)).status).toBe(204);
      client.mode = "bad-proof";
      await client.lookup();
      expect(client.status()).toBe("감사 키 변경 또는 트리 축소 의심");
      expect(client.consistencyHits).toBe(consistencyBefore + 1);

      client.mode = "live";
      await client.lookup();
      expect(client.live()).toBe("철회 확정. 예약 확정 1건");
      expect(client.status().startsWith("감사 증명 확인됨")).toBe(true);
      expect(client.consistencyHits).toBe(consistencyBefore + 2);

      const next = await ed25519();
      world.setNow(new Date(NOW.getTime() + 5_000));
      world.store.rotateAuditKey(next.priv);
      await client.lookup();
      expect(client.status()).toBe("감사 키 변경 또는 트리 축소 의심");
      await client.lookup();
      expect(client.status()).toBe("감사 키 변경 또는 트리 축소 의심");

      const freshDom = installDocument();
      try {
        const fresh = startOwnerClient(world.app, freshDom, taskRef, world.session);
        await fresh.lookup();
        expect(fresh.status().startsWith("감사 증명 확인됨")).toBe(true);
        const viewed = (await (await world.read(taskRef)).json()) as { auditPublicKeys: JsonWebKey[] };
        expect(viewed.auditPublicKeys.map((item) => item.x)).toEqual([world.auditKey.pub.x, next.pub.x]);
      } finally {
        freshDom.restore();
      }
    } finally {
      dom.restore();
      world.close();
    }
  });
});

interface OwnerNode {
  textContent: string;
  value: string;
  children: OwnerNode[];
  listeners: Record<string, Array<() => Promise<void> | void>>;
  classList: { toggle(name: string, on?: boolean): boolean };
  addEventListener(type: string, fn: () => Promise<void> | void): void;
  replaceChildren(): void;
  appendChild(child: OwnerNode): void;
}

function ownerNode(): OwnerNode {
  const node: OwnerNode = {
    textContent: "",
    value: "",
    children: [],
    listeners: {},
    classList: { toggle: () => true },
    addEventListener(type, fn) {
      const listeners = node.listeners[type] ?? [];
      node.listeners[type] = listeners;
      listeners.push(fn);
    },
    replaceChildren() {
      node.children = [];
    },
    appendChild(child) {
      node.children.push(child);
    },
  };
  return node;
}

function installDocument(): { nodes: Map<string, OwnerNode>; restore: () => void } {
  const nodes = new Map<string, OwnerNode>();
  for (const id of ["live", "audit-status", "receipts", "session", "taskRef", "revoke", "lookup", "state-stop", "state-revoked", "state-confirmed", "state-unknown"]) nodes.set(id, ownerNode());
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  globalThis.document = {
    querySelector(selector: string) {
      return selector.startsWith("#") ? (nodes.get(selector.slice(1)) ?? null) : null;
    },
    createElement() {
      return ownerNode();
    },
  } as unknown as Document;
  return {
    nodes,
    restore() {
      globalThis.document = previousDocument;
      globalThis.fetch = previousFetch;
    },
  };
}

function ownerClientSource(): string {
  const html = ownerPage("test-nonce");
  const start = html.indexOf("<script");
  const open = html.indexOf(">", start);
  const close = html.lastIndexOf("</script>");
  if (start < 0 || open < 0 || close < 0) throw new Error("owner script missing");
  return html.slice(open + 1, close);
}

type FetchMode = "live" | "invalid" | "split" | "bad-proof";

function startOwnerClient(app: World["app"], dom: { nodes: Map<string, OwnerNode> }, taskRef: string, session: string) {
  const real = async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const target = url.startsWith("http") ? url : `${SITE}${url}`;
    return app.request(target, { method: init?.method ?? "GET", headers, body: init?.body });
  };
  const state: { mode: FetchMode; consistencyHits: number } = { mode: "live", consistencyHits: 0 };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/audit/consistency")) state.consistencyHits += 1;
    if (state.mode === "invalid" && url.includes("/pilot/v1/tasks/")) return Response.json({ status: "active", receipts: [], audit: [], proofs: [] });
    if (state.mode === "split" && url.includes("/pilot/v1/tasks/")) {
      const response = await real(url, init);
      const body = (await response.json()) as { treeHead?: { rootHash?: string } };
      if (body.treeHead?.rootHash) body.treeHead.rootHash = body.treeHead.rootHash.slice(0, -1) + (body.treeHead.rootHash.endsWith("A") ? "B" : "A");
      return Response.json(body);
    }
    if (state.mode === "bad-proof" && url.includes("/audit/consistency")) {
      const response = await real(url, init);
      const body = (await response.json()) as { proof?: string[] };
      body.proof = ["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"];
      return Response.json(body);
    }
    return real(url, init);
  }) as typeof fetch;
  runInThisContext(`(function(){\n${ownerClientSource()}\n})()`);
  const task = dom.nodes.get("taskRef");
  const sess = dom.nodes.get("session");
  if (!task || !sess) throw new Error("owner fields missing");
  task.value = taskRef;
  sess.value = session;
  return {
    get mode() {
      return state.mode;
    },
    set mode(mode: FetchMode) {
      state.mode = mode;
    },
    get consistencyHits() {
      return state.consistencyHits;
    },
    status: () => dom.nodes.get("audit-status")?.textContent ?? "",
    live: () => dom.nodes.get("live")?.textContent ?? "",
    async lookup() {
      const button = dom.nodes.get("lookup");
      if (!button) throw new Error("lookup missing");
      for (const fn of button.listeners.click ?? []) await fn();
    },
  };
}
