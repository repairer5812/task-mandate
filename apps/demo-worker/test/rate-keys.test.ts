import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MandateStore } from "../src/store";
import { attest, call, callWith, civilLogStub, ed25519, meterRows, ORIGIN, personEnv, resetAll } from "./helpers";

beforeEach(resetAll);
afterEach(() => {
  vi.unstubAllGlobals();
});

function applyFrom(ip: string): Promise<Response> {
  return call(`${ORIGIN}/civil/apply`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: "{}" });
}

function reserveFrom(ip: string): Promise<Response> {
  return call(`${ORIGIN}/reserve`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: "{}" });
}

describe("per-address limits group IPv6 by /64", () => {
  it("rotating the last groups of one /64 does not give a new apply quota", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) statuses.push((await applyFrom(`2001:db8:aaaa:bbbb::${(i + 1).toString(16)}`)).status);
    expect(statuses.filter((status) => status === 429)).toHaveLength(2);
    expect(statuses.slice(0, 20).every((status) => status === 401)).toBe(true);
    // The neighbouring /64 and an IPv4 address have their own quota.
    expect((await applyFrom("2001:db8:aaaa:bbbc::1")).status).toBe(401);
    expect((await applyFrom("203.0.113.40")).status).toBe(401);
  });

  it("the reservation route uses the same grouping", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await reserveFrom(`2001:db8:1:2:${(i + 1).toString(16)}::1`)).status);
    expect(statuses[20]).toBe(429);
    expect((await reserveFrom("2001:db8:1:3::1")).status).not.toBe(429);
  });

  it("the mock attestation quota is per /64", async () => {
    const vars = await personEnv();
    const key = await ed25519();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await attest(vars, key.pub, `2001:db8:cccc:dddd:${(i + 1).toString(16)}::9`)).status);
    expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
    expect((await attest(vars, key.pub, "2001:db8:cccc:ddde::9")).status).toBe(200);
  });

  it("the model quota is per /64", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"service":"basic-pension","durationSec":600,"maxActions":1}' } }] }), { status: 200 }));
    const sources: string[] = [];
    for (let i = 0; i < 5; i++) {
      const response = await callWith({ FACTCHAT_API_KEY: "test-key" }, `${ORIGIN}/sim/interpret`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": `2001:db8:eeee:ffff::${(i + 1).toString(16)}` }, body: JSON.stringify({ text: "기초연금" }) });
      sources.push(((await response.json()) as { source: string }).source);
    }
    expect(sources).toEqual(["llm", "llm", "llm", "rule", "rule"]);
  });
});

describe("a refused limiter hit writes no row", () => {
  it("civil, model, and attestation limiters skip the write once the window is over the limit", async () => {
    const now = Date.now();
    const cases: Array<[string, (store: MandateStore) => Promise<boolean>]> = [
      ["civil", (store) => store.hitCivil("203.0.113.41", now, 2, 60)],
      ["model", (store) => store.hitSimLlm("203.0.113.41", now, 2, 600)],
      ["attest", (store) => store.hitSimAttest("203.0.113.41", now, 2, 600)],
    ];
    for (const [name, hit] of cases) {
      const allowed: boolean[] = [];
      // Two allowed hits, then one that is refused and still stored (count 3), then refused hits that change nothing.
      for (let i = 0; i < 4; i++) {
        await meterRows(async (store) => {
          allowed.push(await hit(store));
        });
      }
      expect(allowed, name).toEqual([true, true, false, false]);
      let last = true;
      const refused = await meterRows(async (store) => {
        last = await hit(store);
      });
      expect(last, name).toBe(false);
      expect(refused.written, name).toBe(0);
    }
    // The window still ends: the same key is allowed again after it.
    const later = now + 61_000;
    const stub = civilLogStub();
    expect(await stub.hitCivil("203.0.113.41", later, 2, 60)).toBe(true);
  });
});
