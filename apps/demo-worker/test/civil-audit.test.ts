import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { canonicalJson, EMPTY_TREE_HASH, issueMandate, type SignedReceiptProof, type SignedTreeHead, verifyAuditConsistency, verifyReceiptProof, verifySignedTreeHead, verifyTaskAuditChain } from "@task-mandate/core";
import { CIVIL_REVOKE_DOMAIN, type CivilAuditProof, civilTaskRef } from "@task-mandate/demo-site";
import { signRequest } from "@task-mandate/node";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";

const ORIGIN = "http://127.0.0.1:8787";

async function call(input: Request | string, init?: RequestInit): Promise<Response> {
  const request = typeof input === "string" ? new Request(input, init) : input;
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function ed25519(): Promise<{ priv: JsonWebKey; pub: JsonWebKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

function b64u(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function readClaims(mandate: string): { iss: string; sub: string; aud: string; tid?: string; jti: string } {
  const part = mandate.trim().split("~")[0]!.split(".")[1]!;
  const b64 = part.replaceAll("-", "+").replaceAll("_", "/");
  return JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
}

async function signRevoke(mandate: string, privJwk: JsonWebKey, at: number, origin = ORIGIN): Promise<string> {
  const claims = readClaims(mandate);
  const message = CIVIL_REVOKE_DOMAIN + canonicalJson({ aud: origin, principal: claims.iss, taskId: claims.tid ?? claims.jti, at });
  const key = await crypto.subtle.importKey("jwk", { kty: privJwk.kty, crv: privJwk.crv, x: privJwk.x, d: privJwk.d }, { name: "Ed25519" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(message));
  return b64u(new Uint8Array(sig));
}

async function signedApply(mandate: string, agentPriv: JsonWebKey, service = "basic-pension"): Promise<Response> {
  const req = await signRequest(new Request(`${ORIGIN}/civil/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ service }) }), { mandate, agentKey: agentPriv });
  return call(req);
}

function alarmAt(name: string): Promise<number | null> {
  const stub = env.MANDATE_STORE.get(env.MANDATE_STORE.idFromName(name));
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

beforeEach(async () => {
  const reset = await call(`${ORIGIN}/reset`, { method: "POST", headers: { "x-reset-token": "test-reset" } });
  expect(reset.status).toBe(200);
});

describe("civil audit & instant revocation", () => {
  it("serves /js/civil-audit.js with noindex", async () => {
    const res = await call(`${ORIGIN}/js/civil-audit.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(await res.text()).toContain("verifySignedTreeHead");
  });

  it("issues verifiable apply proof, revokes via principal signature, refunds action, and keeps alarm null", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const mandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: ORIGIN, task: { type: "apply", resource: "basic-pension" }, limits: { maxActions: 2 }, durationSec: 600 });

    const head0 = (await (await call(`${ORIGIN}/civil/audit/head`)).json()) as { treeHead: SignedTreeHead; publicKey: JsonWebKey };
    expect(head0.treeHead.treeSize).toBe(0);
    expect(head0.treeHead.rootHash).toBe(EMPTY_TREE_HASH);
    expect(await verifySignedTreeHead(head0.treeHead, head0.publicKey)).toBe(true);

    const applied = await signedApply(mandate, agent.priv);
    expect(applied.status).toBe(200);
    const applyBody = (await applied.json()) as { ok: boolean; receiptNo: string; audit: CivilAuditProof };
    expect(applyBody.ok).toBe(true);
    expect(applyBody.audit.entry.body.event).toBe("reservation.confirmed");
    expect(applyBody.audit.entry.body.receiptId).toBe(applyBody.receiptNo);
    expect(await verifyReceiptProof(applyBody.audit, applyBody.audit.publicKey)).toBe(true);

    const at = Math.floor(Date.now() / 1000);
    const sig = await signRevoke(mandate, principal.priv, at);
    const revoked = await call(`${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate, signature: sig, at }) });
    expect(revoked.status).toBe(200);
    const revokeBody = (await revoked.json()) as { ok: boolean; taskRef: string; status: string; alreadyRevoked: boolean; audit: CivilAuditProof };
    expect(revokeBody.ok).toBe(true);
    expect(revokeBody.status).toBe("revoked");
    expect(revokeBody.alreadyRevoked).toBe(false);
    expect(revokeBody.audit.entry.body.event).toBe("task.revoked");
    expect(await verifyReceiptProof(revokeBody.audit, revokeBody.audit.publicKey)).toBe(true);

    const claims = readClaims(mandate);
    expect(revokeBody.taskRef).toBe(await civilTaskRef(ORIGIN, claims.sub, claims.jti));
    expect(await verifyTaskAuditChain([applyBody.audit.entry, revokeBody.audit.entry], revokeBody.audit.publicKey, { origin: ORIGIN, authorityId: "demo-civil", taskRef: revokeBody.taskRef })).toBe(true);

    const consRes = await call(`${ORIGIN}/civil/audit/consistency?from=0&to=2`);
    expect(consRes.status).toBe(200);
    expect(consRes.headers.get("cache-control")).toBe("no-store");
    const consBody = (await consRes.json()) as { from: number; to: number; proof: string[]; treeHead: SignedTreeHead; publicKey: JsonWebKey };
    expect(await verifyAuditConsistency(head0.treeHead, consBody.treeHead, consBody.proof, consBody.publicKey)).toBe(true);

    const blocked = await signedApply(mandate, agent.priv);
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ decision: "deny", code: "REVOKED" });

    // Confirm action count was refunded (remains at 1 rather than incrementing to 2)
    const actionCount = await runInDurableObject(env.MANDATE_STORE.get(env.MANDATE_STORE.idFromName("site")), (_inst, state) => {
      const rows = state.storage.sql.exec("SELECT count FROM actions").toArray();
      return Number(rows[0]?.count ?? 0);
    });
    expect(actionCount).toBe(1);

    const logBody = (await (await call(`${ORIGIN}/civil/log`)).json()) as { entries: Array<{ status: number; code: string | null }> };
    expect(logBody.entries).toHaveLength(2);
    expect(logBody.entries[0]).toMatchObject({ status: 403, code: "REVOKED" });
    expect(logBody.entries[1]).toMatchObject({ status: 200, code: null });

    expect(await alarmAt("civil-log")).toBeNull();
  });

  it("rejects unauthorized revokes and validates consistency bounds", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const attacker = await ed25519();
    const mandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: ORIGIN, task: { type: "apply", resource: "basic-pension" }, limits: { maxActions: 1 }, durationSec: 600 });
    const now = Math.floor(Date.now() / 1000);

    const byAgent = await call(`${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate, signature: await signRevoke(mandate, agent.priv, now), at: now }) });
    expect(byAgent.status).toBe(403);

    const byAttacker = await call(`${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate, signature: await signRevoke(mandate, attacker.priv, now), at: now }) });
    expect(byAttacker.status).toBe(403);

    const stale = await call(`${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate, signature: await signRevoke(mandate, principal.priv, now - 400), at: now - 400 }) });
    expect(stale.status).toBe(403);

    // Ed25519 signatures are 64 bytes. Their base64url form ends with one of a few characters, so replacing the last two characters with "AA" is a no-op whenever the signature already ends that way.
    const signed = mandate.split("~")[0] ?? "";
    const segments = signed.split(".");
    const signature = segments[2] ?? "";
    segments[2] = `${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
    const tampered = `${segments.join(".")}~`;
    const badMandate = await call(`${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate: tampered, signature: await signRevoke(mandate, principal.priv, now), at: now }) });
    expect(badMandate.status).toBe(403);

    const wrongAud = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: "https://other.example", task: { type: "apply", resource: "basic-pension" }, limits: { maxActions: 1 }, durationSec: 600 });
    const badAud = await call(`${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate: wrongAud, signature: await signRevoke(wrongAud, principal.priv, now, "https://other.example"), at: now }) });
    expect(badAud.status).toBe(403);

    const malformed = await call(`${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate: 123 }) });
    expect(malformed.status).toBe(400);

    const tooLarge = await call(`${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate, signature: "x".repeat(20_000), at: now }) });
    expect(tooLarge.status).toBe(413);

    expect((await call(`${ORIGIN}/civil/audit/consistency`)).status).toBe(400);
    expect((await call(`${ORIGIN}/civil/audit/consistency?from=-1`)).status).toBe(400);
    expect((await call(`${ORIGIN}/civil/audit/consistency?from=2&to=1`)).status).toBe(400);
    expect((await call(`${ORIGIN}/civil/audit/consistency?from=0&to=99`)).status).toBe(400);
  });

  it("handles duplicate revoke idempotently, serializes concurrent revoke+apply, and clears on reset", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const mandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: ORIGIN, task: { type: "apply", resource: "basic-pension" }, limits: { maxActions: 2 }, durationSec: 600 });
    const now = Math.floor(Date.now() / 1000);
    const sig = await signRevoke(mandate, principal.priv, now);

    const first = (await (await call(`${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate, signature: sig, at: now }) })).json()) as { alreadyRevoked: boolean; audit: CivilAuditProof };
    const second = (await (await call(`${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate, signature: sig, at: now }) })).json()) as { alreadyRevoked: boolean; audit: CivilAuditProof };
    expect(first.alreadyRevoked).toBe(false);
    expect(second.alreadyRevoked).toBe(true);
    expect(second.audit.treeHead.treeSize).toBe(1);
    expect(await verifyReceiptProof(second.audit, second.audit.publicKey)).toBe(true);

    // Concurrent race test on a fresh mandate
    const raceMandate = await issueMandate({ principalKey: principal.priv, agentPublicKey: agent.pub, audience: ORIGIN, task: { type: "apply", resource: "resident-copy" }, limits: { maxActions: 1 }, durationSec: 600 });
    const raceSig = await signRevoke(raceMandate, principal.priv, now);
    const [raceApply, raceRevoke] = await Promise.all([signedApply(raceMandate, agent.priv, "resident-copy"), call(`${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate: raceMandate, signature: raceSig, at: now }) })]);
    expect(raceRevoke.status).toBe(200);
    const revJson = (await raceRevoke.json()) as { taskRef: string; audit: CivilAuditProof };
    if (raceApply.status === 200) {
      const appJson = (await raceApply.json()) as { audit: SignedReceiptProof & { publicKey: JsonWebKey } };
      expect(appJson.audit.entry.body.leafIndex).toBeLessThan(revJson.audit.entry.body.leafIndex);
      expect(await verifyTaskAuditChain([appJson.audit.entry, revJson.audit.entry], revJson.audit.publicKey, { origin: ORIGIN, authorityId: "demo-civil", taskRef: revJson.taskRef })).toBe(true);
    } else {
      expect(raceApply.status).toBe(403);
      expect(await raceApply.json()).toEqual({ decision: "deny", code: "REVOKED" });
    }

    const reset = await call(`${ORIGIN}/reset`, { method: "POST", headers: { "x-reset-token": "test-reset" } });
    expect(reset.status).toBe(200);
    const headAfter = (await (await call(`${ORIGIN}/civil/audit/head`)).json()) as { treeHead: SignedTreeHead; publicKey: JsonWebKey };
    expect(headAfter.treeHead.treeSize).toBe(0);
    expect(headAfter.treeHead.rootHash).toBe(EMPTY_TREE_HASH);
    expect(await alarmAt("civil-log")).toBeNull();
  });
});
