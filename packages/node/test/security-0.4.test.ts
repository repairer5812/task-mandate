// Regression tests for the 2026-12-11 security review. Each case reproduced a weakness in 0.3.0.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mandatedFetch, registerOnlineRenewal, signRequest } from "@task-mandate/agent";
import { issueMandate, issuePersonAttestation, memoryStore, verifyRequest } from "@task-mandate/core";
import { type MandateEnv, taskMandate } from "@task-mandate/hono";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

const SITE = "https://court.example";
const IDP = "https://idp.example";
type Pair = { key: CryptoKey; priv: JsonWebKey; pub: JsonWebKey };
async function kp(): Promise<Pair> {
  const k = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const priv = await crypto.subtle.exportKey("jwk", k.privateKey);
  const pub = await crypto.subtle.exportKey("jwk", k.publicKey);
  return { key: k.privateKey, priv, pub: { kty: pub.kty, crv: pub.crv, x: pub.x } };
}
const post = (url: string, body: unknown) => new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const result = (d: Awaited<ReturnType<typeof verifyRequest>>) => (d.decision === "allow" ? "allow" : d.code);

describe("one task per person", () => {
  it("refuses a second task content under the same tid", async () => {
    const T0 = new Date("2026-12-01T00:00:00Z");
    const idp = await kp();
    const principal = await kp();
    const agent = await kp();
    const pa = await issuePersonAttestation({ idpKey: idp.priv, idpIssuer: IDP, secret: "s", personId: "alice", audience: SITE, principalPublicKey: principal.pub, durationSec: 86400, now: T0 });
    const config = { origin: SITE, requirePerson: true, onePerPerson: true, personIssuers: [{ iss: IDP, jwks: [idp.pub] }] };
    const store = memoryStore({ now: () => T0 });
    const out: string[] = [];
    for (const task of [
      { type: "reserve", resource: "court-1" },
      { type: "reserve", resource: "court-1" },
      { type: "reserve", resource: "court-2" },
      { type: "apply", resource: "basic-pension" },
    ]) {
      const mandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: SITE, task, personAttestation: pa, taskId: "same-tid", taskBegin: T0, durationSec: 600, now: T0 });
      const signed = await signRequest(post(`${SITE}/x`, {}), { mandate, agentKey: agent.priv, now: T0 });
      out.push(result(await verifyRequest(signed, config, { requireTask: task }, store, T0)));
    }
    expect(out).toEqual(["allow", "allow", "SUPERSEDED", "SUPERSEDED"]);
  });
});

describe("profile v1 resource", () => {
  it("is RESOURCE_UNCHECKED when the route pins only the type, and does not count", async () => {
    const T0 = new Date("2026-12-01T00:00:00Z");
    const principal = await kp();
    const agent = await kp();
    const mandate = await issueMandate({ profile: "v1", principalKey: principal.priv, agentPublicKey: agent.pub, audience: SITE, task: { type: "reserve", resource: "court-3" }, limits: { maxActions: 1 }, taskId: "t1", taskEnd: new Date(T0.getTime() + 600_000), durationSec: 600, now: T0 });
    const store = memoryStore({ now: () => T0 });
    const loose = await signRequest(post(`${SITE}/reserve`, { facility: "court-9" }), { mandate, agentKey: agent.priv, now: T0 });
    expect(result(await verifyRequest(loose, { origin: SITE }, { requireTask: { type: "reserve" } }, store, T0))).toBe("RESOURCE_UNCHECKED");
    expect(store.size().actions).toBe(0);
    const pinned = await signRequest(post(`${SITE}/reserve`, { facility: "court-3" }), { mandate, agentKey: agent.priv, now: T0 });
    expect(result(await verifyRequest(pinned, { origin: SITE }, { requireTask: { type: "reserve", resource: "court-3" } }, store, T0))).toBe("allow");
  });
});

describe("Hono refund", () => {
  it("keeps the action spent on a 3xx and refunds on a 4xx", async () => {
    const principal = await kp();
    const agent = await kp();
    const mandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: SITE, task: { type: "reserve", resource: "court-3" }, limits: { maxActions: 1 }, durationSec: 600 });
    const send = async (app: Hono<MandateEnv>) => (await app.request(await signRequest(post(`${SITE}/reserve`, {}), { mandate, agentKey: agent.priv }))).status;
    let bookings = 0;
    const redirecting = new Hono<MandateEnv>();
    redirecting.post("/reserve", taskMandate({ origin: SITE, store: memoryStore() })({ requireTask: { type: "reserve", resource: "court-3" } }), (c) => {
      bookings += 1;
      return c.redirect("/done", 303);
    });
    expect([await send(redirecting), await send(redirecting), await send(redirecting)]).toEqual([303, 403, 403]);
    expect(bookings).toBe(1);
    const failing = new Hono<MandateEnv>();
    failing.post("/reserve", taskMandate({ origin: SITE, store: memoryStore() })({ requireTask: { type: "reserve", resource: "court-3" } }), (c) => c.json({ full: true }, 409));
    expect([await send(failing), await send(failing)]).toEqual([409, 409]);
  });
});

describe("Hono refund after an error page redirect", () => {
  it("refunds when onError answers a handler error with a 303", async () => {
    const principal = await kp();
    const agent = await kp();
    const mandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: SITE, task: { type: "reserve", resource: "court-3" }, limits: { maxActions: 1 }, durationSec: 600 });
    const app = new Hono<MandateEnv>();
    app.onError((_error, c) => c.redirect("/error", 303));
    let calls = 0;
    app.post("/reserve", taskMandate({ origin: SITE, store: memoryStore() })({ requireTask: { type: "reserve", resource: "court-3" } }), () => {
      calls += 1;
      if (calls === 1) throw new Error("booking failed");
      return new Response("booked", { status: 200 });
    });
    const send = async () => (await app.request(await signRequest(post(`${SITE}/reserve`, {}), { mandate, agentKey: agent.priv }))).status;
    expect(await send()).toBe(303);
    expect(await send()).toBe(200);
  });
});

describe("nonce lifetime", () => {
  it("refuses a replay in the last accepted second of the signature", async () => {
    const C = Date.parse("2026-12-01T00:00:00Z");
    let nowMs = C + 100;
    const clock = () => new Date(nowMs);
    const principal = await kp();
    const agent = await kp();
    const mandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: SITE, task: { type: "reserve", resource: "court-3" }, limits: { maxActions: 5 }, durationSec: 3600, now: clock() });
    const signed = await signRequest(post(`${SITE}/reserve`, {}), { mandate, agentKey: agent.priv, now: clock() });
    const store = memoryStore({ now: clock });
    const route = { requireTask: { type: "reserve", resource: "court-3" } };
    expect(result(await verifyRequest(signed.clone(), { origin: SITE }, route, store, clock()))).toBe("allow");
    nowMs = C + 330_000 + 500;
    expect(result(await verifyRequest(signed.clone(), { origin: SITE }, route, store, clock()))).toBe("REPLAY");
    nowMs = C + 331_000 + 500;
    expect(result(await verifyRequest(signed.clone(), { origin: SITE }, route, store, clock()))).toBe("SIG_INVALID");
  });
});

describe("memoryStore", () => {
  it("does not slow down with 200,000 live nonces", async () => {
    // 0.3.0 swept every row on every call. Now a sweep runs at most once a second, so a call does not pay for
    // every live row. The median of nine batches leaves out the one batch a once-a-second sweep may land in.
    const store = memoryStore();
    const batch = async () => {
      const started = performance.now();
      for (let i = 0; i < 300; i++) await store.claimNonce(`probe-${Math.random()}`, 300);
      return (performance.now() - started) / 300;
    };
    const median = async () => {
      const runs: number[] = [];
      for (let i = 0; i < 9; i++) runs.push(await batch());
      return runs.sort((x, y) => x - y)[4] ?? Number.POSITIVE_INFINITY;
    };
    const empty = await median();
    for (let i = 0; i < 200_000; i++) await store.claimNonce(`fill-${i}`, 300);
    const loaded = await median();
    expect(loaded).toBeLessThan(empty * 10 + 0.05);
  }, 90_000);
});

describe("agent requests", () => {
  it("keeps the caller's abort signal and never follows a redirect", async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? "");
      if (req.url === "/redirect") {
        res.writeHead(307, { location: "/landing" });
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const principal = await kp();
      const agent = await kp();
      const mandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: origin, task: { type: "reserve" }, durationSec: 600 });
      const started = Date.now();
      await expect(mandatedFetch(`${origin}/hang`, { method: "POST", body: "{}", signal: AbortSignal.timeout(300) }, { mandate, agentKey: agent.priv })).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(3000);
      const signed = await signRequest(new Request(`${origin}/redirect`, { method: "POST", body: "{}" }), { mandate, agentKey: agent.priv });
      expect(signed.redirect).toBe("manual");
      await fetch(signed);
      expect(hits.filter((path) => path === "/landing")).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not register a chunk when a stop arrives during signing", async () => {
    const NOW = new Date("2026-12-01T00:00:00Z");
    let stopped = false;
    let registered = 0;
    const outcome = await registerOnlineRenewal({
      plan: { taskId: "t", start: NOW, end: new Date(NOW.getTime() + 3_600_000), chunkSec: 600 },
      stopped: () => stopped,
      now: NOW,
      sign: async () => {
        stopped = true;
        return "token";
      },
      register: async () => {
        registered += 1;
        return { ok: true };
      },
    });
    expect(outcome).toEqual({ state: "local-stop" });
    expect(registered).toBe(0);
  });
});
