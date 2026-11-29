import { decodeMandateUnverified, issueOnlineMandate, issuePersonAttestation, ONLINE_TASK, pairwiseId } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { issueChunk } from "../src/chunk.js";

const SITE = "https://pilot.example";
const NOW = new Date("2026-12-01T00:00:00Z");

async function ed25519(): Promise<{ priv: JsonWebKey; pub: JsonWebKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

describe("online params stay off the v0 chunk record", () => {
  it("issueChunk drops params and issueOnlineMandate keeps them", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const idp = await ed25519();
    const task = { type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats: 1 } };
    const end = new Date(NOW.getTime() + 86_400_000);
    const v0 = await issueChunk({ principalKey: principal.priv, agentPublicKey: agent.pub, record: { taskId: "task-1", site: SITE, task, maxActions: 1, end: end.toISOString() }, nbf: NOW, exp: new Date(NOW.getTime() + 600_000), now: NOW, taskEnd: end });
    const v0Task = decodeMandateUnverified(v0)?.payload.task as { params?: unknown } | undefined;
    expect(v0Task?.params).toBeUndefined();
    const pa = await issuePersonAttestation({ idpKey: idp.priv, idpIssuer: "https://idp.example", secret: "synthetic-person-binding", personId: "person-1", audience: SITE, principalPublicKey: principal.pub, durationSec: 86_400, now: NOW });
    const online = await issueOnlineMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: SITE, authorityId: "auth-pilot", task, limits: { maxActions: 1 }, taskId: "task-1", taskBegin: NOW, taskEnd: end, personAttestation: pa, durationSec: 600, now: NOW });
    const onlineTask = decodeMandateUnverified(online)?.payload.task as { params?: { slot: string; seats: number } } | undefined;
    expect(onlineTask?.params).toEqual({ slot: "S1", seats: 1 });
    expect(await pairwiseId("synthetic-person-binding", "person-1", SITE)).not.toBe("");
  });
});
