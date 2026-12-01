import { memoryStore, TaskMandateError } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { signSdJwtVc } from "../src/issue.js";
import { importPrivateKey, normalizePublicJwk, thumbprint } from "../src/jwk.js";
import { CLAIM, ISSUER_PREFIX } from "../src/profile.js";
import { unixSeconds } from "../src/util.js";
import { code, decide, ed25519, issue, NOW, SITE, signed } from "./helpers.js";

const TASK_END = new Date(NOW.getTime() + 7_200_000);
const V1 = "urn:task-mandate:v1";

describe("profile v1", () => {
  it("still allows a v0 limited mandate without tid or tend", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent);
    const store = memoryStore({ now: () => NOW });
    expect(code(await decide(await signed(token, agent.priv), { store }))).toBe("allow");
    expect(store.size().actions).toBe(1);
  });

  it("still allows a v0 mandate with params when the route has no checker", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { task: { type: "reserve", resource: "court-3", params: { slot: "19:00" } } });
    expect(code(await decide(await signed(token, agent.priv)))).toBe("allow");
  });

  it("refuses to issue a v1 limited mandate without taskId or taskEnd", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const missingId = issue(principal, agent, { profile: "v1", taskEnd: TASK_END });
    const missingEnd = issue(principal, agent, { profile: "v1", taskId: "job-1" });
    await expect(missingId).rejects.toBeInstanceOf(TaskMandateError);
    await expect(missingEnd).rejects.toBeInstanceOf(TaskMandateError);
    await expect(missingId).rejects.toMatchObject({ code: "INPUT_INVALID" });
    await expect(missingEnd).rejects.toMatchObject({ code: "INPUT_INVALID" });
  });

  it("rejects a v1 limited token that omits tend", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await signV1(principal, agent, { limits: { maxActions: 1 }, tid: "job-1" });
    const store = memoryStore({ now: () => NOW });
    expect(code(await decide(await signed(token, agent.priv), { store }))).toBe("MANDATE_MALFORMED");
    expect(store.size().actions).toBe(0);
  });

  it("rejects a v1 limited token that omits tid", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await signV1(principal, agent, { limits: { maxActions: 1 }, tend: unixSeconds(TASK_END) });
    const store = memoryStore({ now: () => NOW });
    expect(code(await decide(await signed(token, agent.priv), { store }))).toBe("MANDATE_MALFORMED");
    expect(store.size().actions).toBe(0);
  });

  it("does not count when a v1 limited mandate hits a route without requireTask", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END });
    const store = memoryStore({ now: () => NOW });
    expect(code(await decide(await signed(token, agent.priv), { route: {}, store }))).toBe("LIMITS_UNBOUND");
    expect(store.size().actions).toBe(0);
  });

  it("does not count when v1 params have no checker", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END, task: { type: "reserve", resource: "court-3", params: { slot: "19:00" } } });
    const store = memoryStore({ now: () => NOW });
    expect(code(await decide(await signed(token, agent.priv), { store }))).toBe("PARAMS_UNCHECKED");
    expect(store.size().actions).toBe(0);
  });

  it("does not count when the v1 params checker returns false", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END, task: { type: "reserve", resource: "court-3", params: { slot: "19:00" } } });
    const store = memoryStore({ now: () => NOW });
    const route = { requireTask: { type: "reserve", resource: "court-3" }, checkParams: () => false };
    expect(code(await decide(await signed(token, agent.priv), { route, store }))).toBe("TASK_NOT_ALLOWED");
    expect(store.size().actions).toBe(0);
  });

  it("carries a v1 action count across chunks until tend", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const task = { type: "reserve", resource: "court-3", params: { slot: "19:00" } };
    const first = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END, task, limits: { maxActions: 2 }, durationSec: 60 });
    const later = new Date(NOW.getTime() + 90_000);
    const second = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END, task, limits: { maxActions: 2 }, durationSec: 60, now: later, notBefore: later });
    let clock = NOW;
    const store = memoryStore({ now: () => clock });
    const route = { requireTask: { type: "reserve", resource: "court-3" }, checkParams: (params: Record<string, unknown>) => params.slot === "19:00" };
    expect(code(await decide(await signed(first, agent.priv), { route, store, now: clock }))).toBe("allow");
    clock = later;
    expect(code(await decide(await signed(second, agent.priv, later), { route, store, now: clock }))).toBe("allow");
    expect(code(await decide(await signed(second, agent.priv, later), { route, store, now: clock }))).toBe("LIMIT_EXCEEDED");
  });

  it("requires a checker when v1 params is an empty object", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END, task: { type: "reserve", resource: "court-3", params: {} } });
    const store = memoryStore({ now: () => NOW });
    expect(code(await decide(await signed(token, agent.priv), { store }))).toBe("PARAMS_UNCHECKED");
    expect(store.size().actions).toBe(0);
  });

  it("allows a v1 mandate without limits or params on a route without requireTask", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", limits: undefined });
    expect(code(await decide(await signed(token, agent.priv), { route: {} }))).toBe("allow");
  });

  it("does not call checkParams for a v0 mandate", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { task: { type: "reserve", resource: "court-3", params: { slot: "19:00" } } });
    const store = memoryStore({ now: () => NOW });
    let calls = 0;
    const route = {
      requireTask: { type: "reserve", resource: "court-3" },
      checkParams: () => {
        calls += 1;
        return false;
      },
    };
    expect(code(await decide(await signed(token, agent.priv), { route, store }))).toBe("allow");
    expect(calls).toBe(0);
    expect(store.size().actions).toBe(1);
  });

  it("reports LIMITS_UNBOUND before an unchecked params object", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END, task: { type: "reserve", resource: "court-3", params: { slot: "19:00" } } });
    const store = memoryStore({ now: () => NOW });
    expect(code(await decide(await signed(token, agent.priv), { route: {}, store }))).toBe("LIMITS_UNBOUND");
    expect(store.size().actions).toBe(0);
  });

  it("does not count when an async v1 checker resolves to a value other than true", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END, task: { type: "reserve", resource: "court-3", params: { slot: "19:00" } } });
    const store = memoryStore({ now: () => NOW });
    const route = { requireTask: { type: "reserve", resource: "court-3" }, checkParams: async () => "true" as unknown as boolean };
    expect(code(await decide(await signed(token, agent.priv), { route, store }))).toBe("TASK_NOT_ALLOWED");
    expect(store.size().actions).toBe(0);
  });

  it("counts when an async v1 checker resolves to true", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END, task: { type: "reserve", resource: "court-3", params: { slot: "19:00" } } });
    const store = memoryStore({ now: () => NOW });
    const route = { requireTask: { type: "reserve", resource: "court-3" }, checkParams: async (params: Record<string, unknown>) => params.slot === "19:00" };
    expect(code(await decide(await signed(token, agent.priv), { route, store }))).toBe("allow");
    expect(store.size().actions).toBe(1);
  });

  it("keeps the nonce when a v1 checker throws and does not count", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END, task: { type: "reserve", resource: "court-3", params: { slot: "19:00" } } });
    const store = memoryStore({ now: () => NOW });
    const request = await signed(token, agent.priv);
    const route = {
      requireTask: { type: "reserve", resource: "court-3" },
      checkParams: () => {
        throw new Error("boom");
      },
    };
    await expect(decide(request, { route, store })).rejects.toThrow("boom");
    expect(store.size().actions).toBe(0);
    expect(code(await decide(request, { route, store }))).toBe("REPLAY");
  });

  it("refuses a profile other than v0 or v1", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const issued = issue(principal, agent, { profile: "v2" as "v0" });
    await expect(issued).rejects.toBeInstanceOf(TaskMandateError);
    await expect(issued).rejects.toMatchObject({ code: "INPUT_INVALID" });
  });

  it("rejects a v0 mandate when the route requires v1 and does not count", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { task: { type: "reserve", resource: "court-3", params: { slot: "19:00" } } });
    const store = memoryStore({ now: () => NOW });
    let calls = 0;
    const route = {
      requireTask: { type: "reserve", resource: "court-3" },
      requireProfile: "v1" as const,
      checkParams: () => {
        calls += 1;
        return true;
      },
    };
    expect(code(await decide(await signed(token, agent.priv), { route, store }))).toBe("PROFILE_MISMATCH");
    expect(calls).toBe(0);
    expect(store.size().actions).toBe(0);
  });

  it("counts a v1 mandate on a route that requires v1", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END });
    const store = memoryStore({ now: () => NOW });
    const route = { requireTask: { type: "reserve", resource: "court-3" }, requireProfile: "v1" as const };
    expect(code(await decide(await signed(token, agent.priv), { route, store }))).toBe("allow");
    expect(store.size().actions).toBe(1);
  });

  it("still checks v1 params after the profile matches", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END, task: { type: "reserve", resource: "court-3", params: { slot: "19:00" } } });
    const store = memoryStore({ now: () => NOW });
    const route = { requireTask: { type: "reserve", resource: "court-3" }, requireProfile: "v1" as const };
    expect(code(await decide(await signed(token, agent.priv), { route, store }))).toBe("PARAMS_UNCHECKED");
    expect(store.size().actions).toBe(0);
  });

  it("rejects any required profile that the mandate does not carry", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent, { profile: "v1", taskId: "job-1", taskEnd: TASK_END });
    const store = memoryStore({ now: () => NOW });
    const route = { requireTask: { type: "reserve" }, requireProfile: "v2" as "v1" };
    expect(code(await decide(await signed(token, agent.priv), { route, store }))).toBe("PROFILE_MISMATCH");
    expect(store.size().actions).toBe(0);
  });

  it("keeps the task type denial ahead of the profile check", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const token = await issue(principal, agent);
    const store = memoryStore({ now: () => NOW });
    const route = { requireTask: { type: "cancel" }, requireProfile: "v1" as const };
    expect(code(await decide(await signed(token, agent.priv), { route, store }))).toBe("TASK_NOT_ALLOWED");
    expect(store.size().actions).toBe(0);
  });
});

async function signV1(principal: { priv: JsonWebKey; pub: JsonWebKey }, agent: { priv: JsonWebKey; pub: JsonWebKey }, extra: { limits?: { maxActions: number }; tend?: number; tid?: string }): Promise<string> {
  const principalPublic = normalizePublicJwk(principal.pub);
  const agentPublic = normalizePublicJwk(agent.pub);
  const iss = `${ISSUER_PREFIX}${await thumbprint(principalPublic)}`;
  const exp = unixSeconds(NOW) + 1800;
  const claims: Record<string, unknown> = {
    [CLAIM.vct]: V1,
    [CLAIM.iss]: iss,
    [CLAIM.sub]: iss,
    [CLAIM.aud]: SITE,
    [CLAIM.cnf]: { [CLAIM.jwk]: agentPublic },
    [CLAIM.task]: { [CLAIM.type]: "reserve", [CLAIM.resource]: "court-3" },
    [CLAIM.iat]: unixSeconds(NOW),
    [CLAIM.nbf]: unixSeconds(NOW),
    [CLAIM.exp]: exp,
    [CLAIM.jti]: "chunk-without-tid",
  };
  if (extra.tid !== undefined) claims[CLAIM.tid] = extra.tid;
  if (extra.tend !== undefined) claims[CLAIM.tend] = extra.tend;
  if (extra.limits !== undefined) claims[CLAIM.limits] = { [CLAIM.maxActions]: extra.limits.maxActions };
  return signSdJwtVc(await importPrivateKey(principal.priv), principalPublic, claims);
}
