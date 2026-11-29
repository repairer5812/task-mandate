import { buildInclusionProof, memoryStore, merkleLeafHash, merkleRoot, signAuditEntry, signTreeHead, taskAuditGenesisHash, verifyRequest } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { canonicalJson, issueMandate, signRequest, verifyAuditConsistency, verifyReceiptProof, verifySignedTreeHead } from "../apps/demo-worker/public/js/task-mandate.js";

const ORIGIN = "https://court.example";
const NOW = new Date("2026-12-18T05:00:00Z");

async function ed25519(): Promise<{ priv: JsonWebKey; pub: JsonWebKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

describe("browser signing bundle", () => {
  it("a mandate issued with the bundle, and its signature, pass verification", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const mandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: ORIGIN, task: { type: "apply", resource: "basic-pension" }, limits: { maxActions: 1 }, durationSec: 600, now: NOW });
    const signed = await signRequest(new Request(`${ORIGIN}/civil/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ service: "basic-pension" }) }), { mandate, agentKey: agent.priv, now: NOW });
    const decision = await verifyRequest(signed, { origin: ORIGIN }, { requireTask: { type: "apply", resource: "basic-pension" } }, memoryStore({ now: () => NOW }), NOW);
    expect(decision.decision).toBe("allow");
  });

  it("exports canonicalJson and Merkle audit verification helpers", async () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    const site = await ed25519();
    const genesis = await taskAuditGenesisHash(ORIGIN, "demo-civil", "t1");
    const e1 = await signAuditEntry({ version: 1, leafIndex: 0, taskRef: "t1", taskSeq: 1, prevTaskHash: genesis, event: "reservation.confirmed", origin: ORIGIN, authorityId: "demo-civil", generation: 1, at: 1_800_000_000 }, site.priv);
    const leaves = [e1.leafHash];
    const sth1 = await signTreeHead({ version: 1, origin: ORIGIN, authorityId: "demo-civil", treeSize: 1, rootHash: await merkleRoot(leaves), at: 1_800_000_000 }, site.priv);
    const proof = { entry: e1, inclusion: { leafIndex: 0, treeSize: 1, path: await buildInclusionProof(leaves, 0, 1) }, treeHead: sth1 };
    expect(await verifySignedTreeHead(sth1, site.pub)).toBe(true);
    expect(await verifyReceiptProof(proof, site.pub)).toBe(true);
    expect(await verifyAuditConsistency(sth1, sth1, [], site.pub)).toBe(true);
    expect(typeof merkleLeafHash).toBe("function");
  });
});
