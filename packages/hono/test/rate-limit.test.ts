import { issueOnlineMandate, issuePersonAttestation, memoryStore, ONLINE_ERROR_VERSION, ONLINE_TASK, type OnlineReceipt, onlineHttpStatus, type Store } from "@task-mandate/core";
import { type MandateEnv, type OnlineEnv, taskMandate, taskMandateOnline } from "@task-mandate/hono";
import { signRequest } from "@task-mandate/node";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { ed25519, issue, type KeyPair, NOW, SITE, signed } from "../../core/test/helpers.js";

const IDP = "https://idp.example";
const AUTHORITY = "auth-pilot";

function pub(key: KeyPair): JsonWebKey {
  return { kty: key.pub.kty, crv: key.pub.crv, x: key.pub.x };
}

function withHeader(request: Request, name: string, value: string): Request {
  const headers = new Headers(request.headers);
  headers.set(name, value);
  return new Request(request.clone(), { headers });
}

function watchStore(): { store: Store; calls: string[] } {
  const inner = memoryStore();
  const calls: string[] = [];
  return {
    calls,
    store: {
      claimNonce: async (nonce, ttl) => {
        calls.push("claimNonce");
        return inner.claimNonce(nonce, ttl);
      },
      consumeAction: async (key, max, ttl) => {
        calls.push("consumeAction");
        return inner.consumeAction(key, max, ttl);
      },
      refundAction: async (key) => {
        calls.push("refundAction");
        return inner.refundAction(key);
      },
      claimPersonSlot: async (input) => {
        calls.push("claimPersonSlot");
        return inner.claimPersonSlot(input);
      },
    },
  };
}

function onlineStore(calls: string[]) {
  const unused = async () => {
    calls.push("other");
    return { ok: false as const, code: "STATUS_UNAVAILABLE" as const, httpStatus: 503 };
  };
  const receipt: OnlineReceipt = { receiptId: "rcpt-1", taskRef: "task-ref", operationId: "op-1", generation: 1, status: "pending", contentHash: "hash", facility: "room-3", slot: "S1", seats: 1 };
  return {
    registerTask: unused,
    registerChunk: unused,
    admit: async () => {
      calls.push("admit");
      return { ok: true as const, value: receipt, httpStatus: 200 };
    },
    revokeTask: unused,
    readTask: unused,
    commitReservation: unused,
    releaseReservation: unused,
  };
}

async function watchVerify<T>(run: (seen: { calls: number; at: number }, stamp: () => number) => Promise<T>): Promise<T> {
  let seq = 0;
  const stamp = () => ++seq;
  const seen = { calls: 0, at: 0 };
  const original = crypto.subtle.verify.bind(crypto.subtle);
  const spy = vi.spyOn(crypto.subtle, "verify").mockImplementation((...args: Parameters<SubtleCrypto["verify"]>) => {
    seen.calls += 1;
    if (seen.at === 0) seen.at = stamp();
    return original(...args);
  });
  try {
    return await run(seen, stamp);
  } finally {
    spy.mockRestore();
  }
}

async function onlineRequest() {
  const idp = await ed25519();
  const principal = await ed25519();
  const agent = await ed25519();
  const pa = await issuePersonAttestation({ idpKey: idp.priv, idpIssuer: IDP, secret: "person-secret", personId: "person-1", audience: SITE, principalPublicKey: principal.pub, durationSec: 86_400, now: NOW });
  const token = await issueOnlineMandate({
    principalKey: principal.priv,
    agentPublicKey: agent.pub,
    audience: SITE,
    authorityId: AUTHORITY,
    task: { type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats: 1 } },
    limits: { maxActions: 2 },
    taskId: "task-1",
    taskBegin: NOW,
    taskEnd: new Date(NOW.getTime() + 86_400_000),
    personAttestation: pa,
    durationSec: 3600,
    now: NOW,
  });
  const body = JSON.stringify({ facility: "room-3", slot: "S1", seats: 1, operationId: "op-1" });
  const request = await signRequest(new Request(`${SITE}/pilot/v1/reservations`, { method: "POST", headers: { "content-type": "application/json" }, body }), { mandate: token, agentKey: agent.priv, now: NOW });
  return { request, config: { origin: SITE, authorityIds: [AUTHORITY], personIssuers: [{ iss: IDP, jwks: [pub(idp)] }] } };
}

describe("pre-crypto rate limit", () => {
  it("returns 429 for taskMandate before verify or store work", async () => {
    expect(onlineHttpStatus("RATE_LIMITED")).toBe(429);
    const principal = await ed25519();
    const agent = await ed25519();
    const request = await signed(await issue(principal, agent), agent.priv);
    const watched = watchStore();
    let hitAt = 0;
    let seenKey = "";
    let seenNow: Date | undefined;
    await watchVerify(async (verify, stamp) => {
      const app = new Hono<MandateEnv>();
      app.post(
        "/reserve",
        taskMandate({
          origin: SITE,
          store: watched.store,
          now: () => NOW,
          rateLimiter: {
            hit: async (key, now) => {
              seenKey = key;
              seenNow = now;
              hitAt = stamp();
              return false;
            },
          },
          rateLimitKey: (c) => c.req.header("x-client") ?? "none",
        })({ requireTask: { type: "reserve" } }),
        (c) => c.json({ ok: true }),
      );
      const response = await app.request(withHeader(request, "x-client", "alice"));
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ decision: "deny", code: "RATE_LIMITED", error: "rate-limited" });
      expect(verify.calls).toBe(0);
      expect(hitAt).toBeGreaterThan(0);
      expect(verify.at).toBe(0);
    });
    expect(watched.calls).toEqual([]);
    expect(seenKey).toBe("alice");
    expect(seenNow).toBe(NOW);
  });

  it("uses cf-connecting-ip or unknown, and still verifies when the limiter allows the call", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent);
    const limited = watchStore();
    const keys: string[] = [];
    const deny = new Hono<MandateEnv>();
    deny.post(
      "/reserve",
      taskMandate({
        origin: SITE,
        store: limited.store,
        now: () => NOW,
        rateLimiter: {
          hit: async (key) => {
            keys.push(key);
            return false;
          },
        },
      })({ requireTask: { type: "reserve" } }),
      (c) => c.json({ ok: true }),
    );
    expect((await deny.request(withHeader(await signed(token, agent.priv), "cf-connecting-ip", "203.0.113.9"))).status).toBe(429);
    expect((await deny.request(await signed(token, agent.priv))).status).toBe(429);
    expect((await deny.request(withHeader(await signed(token, agent.priv), "cf-connecting-ip", ""))).status).toBe(429);
    expect(keys).toEqual(["203.0.113.9", "unknown", "unknown"]);
    expect(limited.calls).toEqual([]);

    const allowed = watchStore();
    let hitAt = 0;
    await watchVerify(async (verify, stamp) => {
      const app = new Hono<MandateEnv>();
      app.post(
        "/reserve",
        taskMandate({
          origin: SITE,
          store: allowed.store,
          now: () => NOW,
          rateLimiter: {
            hit: async () => {
              hitAt = stamp();
              return true;
            },
          },
        })({ requireTask: { type: "reserve" } }),
        (c) => c.json({ ok: true }),
      );
      expect((await app.request(await signed(token, agent.priv))).status).toBe(200);
      expect(verify.calls).toBeGreaterThan(0);
      expect(hitAt).toBeLessThan(verify.at);
    });
    expect(allowed.calls).toContain("claimNonce");

    let keyed = false;
    const open = new Hono<MandateEnv>();
    open.post(
      "/reserve",
      taskMandate({
        origin: SITE,
        store: memoryStore(),
        now: () => NOW,
        rateLimitKey: () => {
          keyed = true;
          return "unused";
        },
      })({ requireTask: { type: "reserve" } }),
      (c) => c.json({ ok: true }),
    );
    expect((await open.request(await signed(token, agent.priv))).status).toBe(200);
    expect(keyed).toBe(false);
  });

  it("returns the pilot 429 body before online verify or store work", async () => {
    const { request, config } = await onlineRequest();
    const calls: string[] = [];
    let hitAt = 0;
    let seenKey = "";
    await watchVerify(async (verify, stamp) => {
      const app = new Hono<OnlineEnv>();
      app.post(
        "/pilot/v1/reservations",
        taskMandateOnline({
          ...config,
          store: onlineStore(calls),
          now: () => NOW,
          rateLimiter: {
            hit: async (key) => {
              seenKey = key;
              hitAt = stamp();
              return false;
            },
          },
        }),
        (c) => c.json({ ok: true }),
      );
      const response = await app.request(withHeader(request, "cf-connecting-ip", "198.51.100.4"));
      expect(response.status).toBe(429);
      const body = (await response.json()) as { version: number; code: string; request_id: string };
      expect(body).toMatchObject({ version: ONLINE_ERROR_VERSION, code: "RATE_LIMITED" });
      expect(body.request_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      expect(verify.calls).toBe(0);
      expect(verify.at).toBe(0);
    });
    expect(calls).toEqual([]);
    expect(seenKey).toBe("198.51.100.4");
    expect(hitAt).toBeGreaterThan(0);

    const again = await onlineRequest();
    const admitted: string[] = [];
    let allowHit = 0;
    await watchVerify(async (verify, stamp) => {
      const app = new Hono<OnlineEnv>();
      app.post(
        "/pilot/v1/reservations",
        taskMandateOnline({
          ...again.config,
          store: onlineStore(admitted),
          now: () => NOW,
          rateLimiter: {
            hit: async () => {
              allowHit = stamp();
              return true;
            },
          },
          rateLimitKey: () => "custom-online",
        }),
        (c) => c.json({ ok: true }),
      );
      const response = await app.request(again.request);
      expect(response.status).toBe(200);
      expect(verify.calls).toBeGreaterThan(0);
      expect(allowHit).toBeLessThan(verify.at);
    });
    expect(admitted).toEqual(["admit"]);

    const unknownCalls: string[] = [];
    const seen: string[] = [];
    const blocked = new Hono<OnlineEnv>();
    blocked.post(
      "/pilot/v1/reservations",
      taskMandateOnline({
        ...config,
        store: onlineStore(unknownCalls),
        now: () => NOW,
        rateLimiter: {
          hit: async (key) => {
            seen.push(key);
            return false;
          },
        },
      }),
      (c) => c.json({ ok: true }),
    );
    const first = (await (await blocked.request(request.clone())).json()) as { request_id: string };
    const second = (await (await blocked.request(withHeader(request, "cf-connecting-ip", ""))).json()) as { request_id: string };
    expect(seen).toEqual(["unknown", "unknown"]);
    expect(first.request_id).not.toBe(second.request_id);
    expect(unknownCalls).toEqual([]);
  });
});
