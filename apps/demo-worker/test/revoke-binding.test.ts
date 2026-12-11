import { verifyReceiptProof } from "@task-mandate/core";
import type { CivilAuditProof } from "@task-mandate/demo-site";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMandate, attestedMandate, call, ed25519, issuerOf, ORIGIN, personEnv, readClaims, resetAll, revoke, selfSignedToken, signedApply } from "./helpers";

beforeEach(resetAll);

interface Claims {
  iss: string;
  sub: string;
  tid: string;
  exp: number;
  pa: string;
}

async function treeSize(): Promise<number> {
  const head = (await (await call(`${ORIGIN}/civil/audit/head`)).json()) as { treeHead: { treeSize: number } };
  return head.treeHead.treeSize;
}

describe("revoke binds the signer to the task owner", () => {
  it("another key cannot revoke an attested task by copying sub and the task id", async () => {
    const vars = await personEnv();
    const victim = await attestedMandate(vars, "203.0.113.10", { maxActions: 3 });
    expect((await signedApply(vars, victim.mandate, victim.agent.priv, "203.0.113.10")).status).toBe(200);
    const seen = readClaims(victim.mandate) as unknown as Claims;
    const attacker = await ed25519();
    const attackerIss = await issuerOf(attacker.pub);
    const base = { iss: attackerIss, sub: seen.sub, aud: ORIGIN, jti: "x", tid: seen.tid, exp: seen.exp };

    const junkPa = await revoke(vars, await selfSignedToken(attacker, { ...base, pa: "x" }), attacker, attackerIss, seen.tid, "198.51.100.10");
    expect(junkPa.status).toBe(403);
    expect(await junkPa.json()).toEqual({ error: "person-invalid" });

    // The victim's real attestation names the victim's key, not the attacker's.
    const copiedPa = await revoke(vars, await selfSignedToken(attacker, { ...base, pa: seen.pa }), attacker, attackerIss, seen.tid, "198.51.100.10");
    expect(copiedPa.status).toBe(403);
    expect(await copiedPa.json()).toEqual({ error: "person-invalid" });

    expect((await signedApply(vars, victim.mandate, victim.agent.priv, "203.0.113.10")).status).toBe(200);
  });

  it("the agent key cannot revoke with the real mandate", async () => {
    const vars = await personEnv();
    const victim = await attestedMandate(vars, "203.0.113.11");
    const seen = readClaims(victim.mandate) as unknown as Claims;
    const byAgent = await revoke(vars, victim.mandate, victim.agent, seen.iss, seen.tid, "198.51.100.11");
    expect(byAgent.status).toBe(403);
    expect(await byAgent.json()).toEqual({ error: "sig-invalid" });
  });

  it("the owner revokes, and the task is REVOKED afterwards", async () => {
    const vars = await personEnv();
    const owner = await attestedMandate(vars, "203.0.113.12", { maxActions: 3 });
    expect((await signedApply(vars, owner.mandate, owner.agent.priv, "203.0.113.12")).status).toBe(200);
    const seen = readClaims(owner.mandate) as unknown as Claims;
    const revoked = await revoke(vars, owner.mandate, owner.principal, seen.iss, seen.tid, "203.0.113.12");
    expect(revoked.status).toBe(200);
    const body = (await revoked.json()) as { status: string; audit: CivilAuditProof };
    expect(body.status).toBe("revoked");
    expect(body.audit.entry.body.event).toBe("task.revoked");
    expect(await verifyReceiptProof(body.audit, body.audit.publicKey)).toBe(true);
    const after = await signedApply(vars, owner.mandate, owner.agent.priv, "203.0.113.12");
    expect(after.status).toBe(403);
    expect(await after.json()).toEqual({ decision: "deny", code: "REVOKED" });
  });

  it("with a person required, a token without an attestation adds no audit leaf", async () => {
    const vars = await personEnv();
    const before = await treeSize();
    for (let i = 0; i < 5; i++) {
      const key = await ed25519();
      const iss = await issuerOf(key.pub);
      const response = await revoke(vars, await selfSignedToken(key, { iss, sub: iss, aud: ORIGIN, jti: `junk-${i}` }), key, iss, `junk-${i}`, "198.51.100.12");
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "person-required" });
    }
    expect(await treeSize()).toBe(before);
  });

  it("without a person requirement, the principal still revokes an unattested task", async () => {
    const principal = await ed25519();
    const agent = await ed25519();
    const mandate = await applyMandate(principal, agent);
    const seen = readClaims(mandate) as unknown as Claims;
    const revoked = await revoke({}, mandate, principal, seen.iss, seen.tid, "203.0.113.13");
    expect(revoked.status).toBe(200);
    expect((await signedApply({}, mandate, agent.priv, "203.0.113.13")).status).toBe(403);
  });
});
