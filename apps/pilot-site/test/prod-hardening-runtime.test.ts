import { DatabaseSync } from "node:sqlite";
import { verifyReceiptProof } from "@task-mandate/core";
import { describe, expect, it, vi } from "vitest";
import { createPilotApp } from "../src/app.js";
import type { PilotLogEntry } from "../src/log.js";
import { ownerPage } from "../src/page.js";
import { DEFAULT_RATE_LIMIT, memoryRateLimiter } from "../src/rate-limit.js";
import { type OpenPilotStoreOptions, openPilotStore, restorePilotFile } from "../src/store/online-store.js";
import { AUTHORITY, createWorld, ed25519, HANDLER_SECRET, NOW, PERSON_SECRET, reservationJson, SESSION_SECRET, SITE, taskRefOf } from "./fixture.js";
import { appOn, confirmed, countRows, installDocument, startOwnerClient } from "./prod-hardening-helpers.js";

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
    // 0.4.0: a full key map sends a new key to the shared overflow bucket. It is no longer refused outright.
    const secondIp = await narrow.request(`${SITE}/pilot/v1/audit/consistency?from=0`, { headers: { "cf-connecting-ip": "203.0.113.11" } });
    expect(secondIp.status).toBe(200);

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
    const world = await createWorld({ maxActions: 5, seats: 8 });
    const filename = world.filename;
    world.close();
    // 0.4.0: one task cannot fill the site cap, so two tasks fill it here. `maxNoncesPerTask` must stay below `maxNonces`.
    const store = openPilotStore(filename, { now: world.now, clockSkewSec: 30, auditKey: world.auditKey.priv, origin: SITE, authorityId: AUTHORITY, maxNonces: 4, maxNoncesPerTask: 3 } as OpenPilotStoreOptions);
    store.seedSeats("room-3", "S1", 8);
    const app = createPilotApp({ origin: SITE, authorityId: AUTHORITY, store, handlerSecret: HANDLER_SECRET, sessionSecret: SESSION_SECRET, allowTestAuth: true, auditKey: world.auditKey.priv, personIssuers: world.config.personIssuers, now: world.now, clockSkewSec: 30 });
    try {
      const token = await world.issue({ jti: "nonce-cap", taskId: "nonce-task" });
      const created = await app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE, "content-type": "application/json" }, body: JSON.stringify({ consent: true, mandate: token }) });
      const taskRef = await taskRefOf(created);
      expect((await app.request(`${SITE}/pilot/v1/tasks/${taskRef}/chunks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE, "content-type": "application/json" }, body: JSON.stringify({ mandate: token }) })).status).toBe(204);
      const admit = async (operationId: string) => app.request(await world.sign(token, reservationJson(operationId)));
      const otherToken = await world.issue({ jti: "nonce-cap-b", taskId: "nonce-task-b" });
      const otherRef = await taskRefOf(await app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE, "content-type": "application/json" }, body: JSON.stringify({ consent: true, mandate: otherToken }) }));
      expect((await app.request(`${SITE}/pilot/v1/tasks/${otherRef}/chunks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE, "content-type": "application/json" }, body: JSON.stringify({ mandate: otherToken }) })).status).toBe(204);
      const admitOther = async (operationId: string) => app.request(await world.sign(otherToken, reservationJson(operationId)));
      expect((await admit("nonce-1")).status).toBe(200);
      expect((await admit("nonce-2")).status).toBe(200);
      expect((await admitOther("nonce-b1")).status).toBe(200);
      expect((await admitOther("nonce-b2")).status).toBe(200);
      const blocked = await admit("nonce-3");
      expect(blocked.status).toBe(503);
      expect(await blocked.json()).toMatchObject({ code: "STATUS_UNAVAILABLE" });
      expect(countRows(filename, "SELECT COUNT(*) AS n FROM online_nonces")).toBe(4);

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
      // 0.4.0: the log carries the route pattern, not the concrete path.
      const entry = logs.find((item) => item.path === "/pilot/v1/tasks/:taskRef");
      expect(entry).toMatchObject({ requestId: body.request_id, method: "GET", path: "/pilot/v1/tasks/:taskRef", status: missing.status, code: body.code });
      expect(JSON.stringify(logs)).not.toContain("missing-task");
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
