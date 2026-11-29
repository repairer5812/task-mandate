import { readFileSync } from "node:fs";
import { assertOnlineConfig, issueMandate, memoryStore, ONLINE_CONSTRAINT, TaskMandateError, verifyOnlineRequest, verifyRequest } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { CONSTRAINTS, createWorld, NOW, reservationJson, SITE } from "../../../apps/pilot-site/test/fixture.js";
import { taskMandateOnline } from "../../hono/src/index.js";

const expected = JSON.parse(readFileSync(new URL("../../../vectors/online-v1/expectations.json", import.meta.url), "utf8")).cases as Record<string, string>;

function want(name: string): string {
  const code = expected[name];
  if (!code) throw new Error(`missing expectation ${name}`);
  return code;
}

function rewritePayload(token: string, edit: (payload: Record<string, unknown>) => void): string {
  const trimmed = token.trim();
  const mark = trimmed.indexOf("~");
  const jwt = mark === -1 ? trimmed : trimmed.slice(0, mark);
  const suffix = mark === -1 ? "" : trimmed.slice(mark);
  const parts = jwt.split(".");
  const payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString()) as Record<string, unknown>;
  edit(payload);
  parts[1] = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${parts.join(".")}${suffix}`;
}

describe("online profile", () => {
  it("allows two signed mandates after their chunks are registered", async () => {
    const world = await createWorld();
    const first = await world.issue({ jti: "chunk-1" });
    const created = await world.register(first);
    expect(created.status).toBe(201);
    const taskRef = ((await created.json()) as { taskRef: string }).taskRef;
    expect((await world.chunk(taskRef, first)).status).toBe(204);
    const second = await world.issue({ jti: "chunk-2", durationSec: 1800 });
    expect((await world.chunk(taskRef, second)).status).toBe(204);
    const left = await verifyOnlineRequest(await world.sign(first, reservationJson("op-1")), world.config, world.store, world.now());
    const right = await verifyOnlineRequest(await world.sign(second, reservationJson("op-2")), world.config, world.store, world.now());
    expect(want("registered-chunk")).toBe("allow");
    expect(left.ok && right.ok).toBe(true);
    expect(world.store.inspect(taskRef)).toMatchObject({ pending: 2, confirmed: 0 });
    expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    world.close();
  });

  it("rejects v0, unknown vct, bad constraints, and a private JWK before any seat change", async () => {
    const world = await createWorld();
    const principal = world.principal;
    const v0 = await issueMandate({ principalKey: principal.priv, agentPublicKey: world.agent.pub, audience: SITE, task: { type: "reserve", resource: "room-3" }, durationSec: 600, now: NOW });
    const online = await world.issue({ jti: "base" });
    const cases: Array<[string, string]> = [
      ["v0-token-on-online", v0],
      [
        "unknown-vct",
        rewritePayload(online, (payload) => {
          payload.vct = "urn:example:unknown";
        }),
      ],
      ["missing-constraint", await world.issue({ requiredConstraints: [ONLINE_CONSTRAINT.state, ONLINE_CONSTRAINT.schema] })],
      ["unknown-constraint", await world.issue({ requiredConstraints: [...CONSTRAINTS, "urn:example:not-a-constraint"] })],
      ["constraint-type", await world.issue({ requiredConstraints: [...CONSTRAINTS, 1] as unknown as string[] })],
      [
        "private-jwk",
        rewritePayload(online, (payload) => {
          (payload.cnf as { jwk: Record<string, unknown> }).jwk.d = "AAAA";
        }),
      ],
    ];
    for (const [name, token] of cases) {
      const verdict = await verifyOnlineRequest(await world.sign(token, reservationJson(name)), world.config, world.store, world.now());
      expect(verdict.ok, name).toBe(false);
      if (!verdict.ok) expect(verdict.code, name).toBe(want(name));
    }
    expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    world.close();
  });

  it("keeps the v0 verifier on MANDATE_MALFORMED for the pilot vct", async () => {
    const world = await createWorld();
    const token = await world.issue();
    const store = memoryStore({ now: world.now });
    const decision = await verifyRequest(await world.sign(token, reservationJson("v0-path")), { origin: SITE }, {}, store, world.now());
    expect(decision).toMatchObject({ decision: "deny", code: want("online-token-on-v0") });
    expect(store.size()).toEqual({ nonces: 0, actions: 0, people: 0 });
    world.close();
  });

  it("does not trust an unconfigured authority or a URL carried in the token", async () => {
    const world = await createWorld();
    let lookups = 0;
    const fetched: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      return new Response("unreachable");
    }) as typeof fetch;
    try {
      const foreign = await world.issue({ authorityId: "other-authority", statusUrl: "https://evil.example/status", jwksUri: "https://evil.example/jwks", schemaUrl: "https://evil.example/schema" });
      const denied = await verifyOnlineRequest(await world.sign(foreign, reservationJson("auth")), world.config, world.store, world.now(), {
        lookup: async () => {
          lookups += 1;
          return {};
        },
      });
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.code).toBe(want("unknown-authority"));
      const token = await world.issue({ jti: "urls", statusUrl: "https://evil.example/status", jwksUri: "https://evil.example/jwks", schemaUrl: "https://evil.example/schema" });
      const created = await world.register(token);
      const taskRef = ((await created.json()) as { taskRef: string }).taskRef;
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      const allowed = await verifyOnlineRequest(await world.sign(token, reservationJson("urls")), world.config, world.store, world.now(), {
        lookup: async () => {
          lookups += 1;
          return {};
        },
      });
      expect(want("presented-url-ignored")).toBe("allow");
      expect(allowed.ok).toBe(true);
      expect(lookups).toBe(0);
      expect(fetched).toEqual([]);
    } finally {
      globalThis.fetch = original;
    }
    world.close();
  });

  it("rejects a v0 store at configuration time", async () => {
    const world = await createWorld();
    expect(() => assertOnlineConfig(world.config, memoryStore())).toThrow(TaskMandateError);
    expect(() => assertOnlineConfig(world.config, memoryStore())).toThrow(/v0 Store/);
    expect(() => taskMandateOnline({ ...world.config, store: memoryStore() })).toThrow(/v0 Store/);
    world.close();
  });
});
