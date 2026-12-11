import { issueMandate } from "@task-mandate/core";
import { signRequest } from "@task-mandate/node";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMandate, call, ed25519, ORIGIN, resetAll, signedApply } from "./helpers";

beforeEach(resetAll);

async function logCodes(): Promise<Array<string | null>> {
  const body = (await (await call(`${ORIGIN}/civil/log`)).json()) as { entries: Array<{ code: string | null }> };
  return body.entries.map((entry) => entry.code);
}

describe("the civil desk takes profile v1 only", () => {
  it("a v0 mandate is PROFILE_MISMATCH and a v1 mandate is accepted", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const v0 = await signedApply({}, await applyMandate(principal, agent, { profile: "v0" }), agent.priv, "203.0.113.20");
    expect(v0.status).toBe(403);
    expect(await v0.json()).toEqual({ decision: "deny", code: "PROFILE_MISMATCH" });

    const v1 = await signedApply({}, await applyMandate(principal, agent), agent.priv, "203.0.113.20");
    expect(v1.status).toBe(200);
    expect(((await v1.json()) as { receiptNo: string }).receiptNo).toMatch(/^MO-[A-Z0-9]{8}$/);
    expect(await logCodes()).toEqual([null, "PROFILE_MISMATCH"]);
  });

  it("a v1 mandate is counted by its limits", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const mandate = await applyMandate(principal, agent, { maxActions: 2 });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await signedApply({}, mandate, agent.priv, "203.0.113.21")).status);
    expect(statuses).toEqual([200, 200, 403]);
    expect((await logCodes())[0]).toBe("LIMIT_EXCEEDED");
  });

  it("a v1 mandate with a resource is RESOURCE_UNCHECKED when the body names no service", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const mandate = await applyMandate(principal, agent);
    const missing = await signedApply({}, mandate, agent.priv, "203.0.113.22", {});
    expect(missing.status).toBe(403);
    expect(await missing.json()).toEqual({ decision: "deny", code: "RESOURCE_UNCHECKED" });
    // The refusal came before the count, so the one action is still there.
    expect((await signedApply({}, mandate, agent.priv, "203.0.113.22")).status).toBe(200);
  });

  it("the reservation route still takes a v0 mandate", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const mandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: ORIGIN, task: { type: "reserve", resource: "court-3" }, limits: { maxActions: 1 }, durationSec: 600 });
    const request = await signRequest(new Request(`${ORIGIN}/reserve`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.23" }, body: JSON.stringify({ facility: "court-3" }) }), { mandate, agentKey: agent.priv });
    expect((await call(request)).status).toBe(200);
  });
});
