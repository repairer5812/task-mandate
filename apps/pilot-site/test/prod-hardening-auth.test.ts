import { DatabaseSync } from "node:sqlite";
import { bindOwner, onlineKeyIds, openOnlineMandate, PROFILE, type SignedAuditEntry, type SignedReceiptProof, type SignedTreeHead, thumbprint, verifyAuditConsistency, verifyReceiptProof, verifySignedTreeHead, verifyTaskAuditChain } from "@task-mandate/core";
import type { ExternalActorResolver } from "@task-mandate/hono";
import { describe, expect, it } from "vitest";
import { createPilotApp, type PilotAppOptions } from "../src/app.js";
import { mintTestSession } from "../src/auth/test-auth.js";
import { memoryRateLimiter } from "../src/rate-limit.js";
import { createAuditSigner, createEphemeralAuditSigner } from "../src/store/audit.js";
import { openPilotStore } from "../src/store/online-store.js";
import { AUTHORITY, CONSTRAINTS, createWorld, ed25519, HANDLER_SECRET, IDP, NOW, reservationJson, SESSION_SECRET, SITE, taskRefOf } from "./fixture.js";
import { appOn, confirmed, countRows, tempFile, throwsConfig } from "./prod-hardening-helpers.js";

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
      const base = { origin: SITE, authorityId: AUTHORITY, personIssuers: [] as PilotAppOptions["personIssuers"], handlerSecret: "handler-secret-value-0123456789ab" };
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
      const matched = createPilotApp({ ...base, store: explicit, auditKey: key.priv, sessionSecret: "session-secret-value-0123456789ab" });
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
