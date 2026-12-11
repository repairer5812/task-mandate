import { describe, expect, it } from "vitest";

const ORIGIN = "https://court.example";

async function ed25519(): Promise<{ priv: JsonWebKey; pub: JsonWebKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

describe("browser bundle under a policy without unsafe-eval", () => {
  it("loading the bundle and issuing, signing, and checking with it never builds code from a string", async () => {
    // The demo pages send script-src without unsafe-eval. A browser reports even a caught `new Function` probe.
    const original = globalThis.Function;
    let built = 0;
    globalThis.Function = new Proxy(original, {
      construct(target, args) {
        built += 1;
        return Reflect.construct(target, args);
      },
      apply(target, self, args) {
        built += 1;
        return Reflect.apply(target, self, args);
      },
    });
    try {
      const bundle = await import("../apps/demo-worker/public/js/task-mandate.js");
      const principal = await ed25519();
      const agent = await ed25519();
      const now = new Date();
      const mandate = await bundle.issueMandate({ profile: "v1", principalKey: principal.priv, agentPublicKey: agent.pub, audience: ORIGIN, task: { type: "apply", resource: "basic-pension" }, limits: { maxActions: 1 }, taskId: "t1", taskBegin: now, taskEnd: new Date(now.getTime() + 600_000), durationSec: 600, now });
      const signed = await bundle.signRequest(new Request(`${ORIGIN}/civil/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ service: "basic-pension" }) }), { mandate, agentKey: agent.priv });
      expect(signed.headers.get("signature")).toBeTruthy();
      expect(bundle.canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
      expect(await bundle.verifySignedTreeHead({ version: 1, origin: ORIGIN, authorityId: "demo-civil", treeSize: 0, rootHash: "x", at: 1, keyId: "k", signature: "s" }, agent.pub)).toBe(false);
    } finally {
      globalThis.Function = original;
    }
    expect(built).toBe(0);
  });
});
