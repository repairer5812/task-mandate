import { issueOnlineMandate, issuePersonAttestation, ONLINE_TASK } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { assertOnlineSendable, registerOnlineRenewal } from "../src/online-renew.js";

const SITE = "https://pilot.example";
const NOW = new Date("2026-12-01T00:00:00Z");
const END = new Date(NOW.getTime() + 86_400_000);

async function ed25519(): Promise<{ priv: JsonWebKey; pub: JsonWebKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

describe("online renewal", () => {
  it("treats tm stop as a local stop and does not register a chunk", async () => {
    let signed = false;
    let registered = false;
    const stopped = await registerOnlineRenewal({
      plan: { taskId: "task-1", start: NOW, end: END, chunkSec: 600 },
      stopped: true,
      now: NOW,
      sign: async () => {
        signed = true;
        return "mandate";
      },
      register: async () => {
        registered = true;
        return { ok: true };
      },
    });
    expect(stopped).toEqual({ state: "local-stop" });
    expect(signed).toBe(false);
    expect(registered).toBe(false);
  });

  it("does not report a chunk as issued when registration fails", async () => {
    const rejected = await registerOnlineRenewal({ plan: { taskId: "task-1", start: NOW, end: END, chunkSec: 600 }, stopped: false, now: NOW, sign: async () => "mandate", register: async () => ({ ok: false, code: "TASK_REVOKED" }) });
    expect(rejected).toEqual({ state: "rejected", code: "TASK_REVOKED" });
    const issued = await registerOnlineRenewal({ plan: { taskId: "task-1", start: NOW, end: END, chunkSec: 600 }, stopped: false, now: new Date(NOW.getTime() + 400_000), current: { nbf: NOW, exp: new Date(NOW.getTime() + 600_000) }, sign: async () => "next-mandate", register: async () => ({ ok: true }) });
    expect(issued).toEqual({ state: "issued", mandate: "next-mandate" });
  });

  it("checks the pilot profile before sending", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const idp = await ed25519();
    const pa = await issuePersonAttestation({ idpKey: idp.priv, idpIssuer: "https://idp.example", secret: "synthetic-person-binding", personId: "person-1", audience: SITE, principalPublicKey: principal.pub, durationSec: 86_400, now: NOW });
    const token = await issueOnlineMandate({
      principalKey: principal.priv,
      agentPublicKey: agent.pub,
      audience: SITE,
      authorityId: "auth-pilot",
      task: { type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats: 1 } },
      limits: { maxActions: 1 },
      taskId: "task-1",
      taskBegin: NOW,
      taskEnd: END,
      personAttestation: pa,
      durationSec: 600,
      now: NOW,
    });
    await expect(assertOnlineSendable(token, `${SITE}/pilot/v1/reservations`, NOW)).resolves.toBeUndefined();
    await expect(assertOnlineSendable(token, "https://other.example/pilot/v1/reservations", NOW)).rejects.toThrow(/audience/);
  });
});
