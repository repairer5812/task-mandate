// Regression test for the 2026-12-11 security review: a claim hidden in a disclosure was ignored.
import { uint8ArrayToBase64Url } from "@sd-jwt/core";
import { SdJwtVcInstance } from "@sd-jwt/sd-jwt-vc";
import { describe, expect, it } from "vitest";
import { signRequest } from "../../agent/src/index.js";
import { memoryStore, thumbprint, verifyRequest } from "../src/index.js";

const SITE = "https://court.example";
async function kp() {
  const k = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const priv = await crypto.subtle.exportKey("jwk", k.privateKey);
  const pub = await crypto.subtle.exportKey("jwk", k.publicKey);
  return { key: k.privateKey, priv, pub: { kty: pub.kty, crv: pub.crv, x: pub.x } as JsonWebKey };
}
const post = (url: string, body: unknown) => new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const result = (d: Awaited<ReturnType<typeof verifyRequest>>) => (d.decision === "allow" ? "allow" : d.code);

describe("selective disclosure", () => {
  it("rejects a mandate that hides a claim in a disclosure", async () => {
    const principal = await kp();
    const agent = await kp();
    const iss = `urn:jwk-thumbprint:sha-256:${await thumbprint(principal.pub)}`;
    const now = Math.floor(Date.now() / 1000);
    const vc = new SdJwtVcInstance({
      signAlg: "EdDSA",
      hasher: async (data: string | ArrayBuffer) => new Uint8Array(await crypto.subtle.digest("SHA-256", typeof data === "string" ? new TextEncoder().encode(data) : data)),
      saltGenerator: (n: number) => uint8ArrayToBase64Url(crypto.getRandomValues(new Uint8Array(n))),
      signer: async (data: string) => uint8ArrayToBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, principal.key, new TextEncoder().encode(data)))),
    });
    const claims = { vct: "urn:task-mandate:v0", iss, sub: iss, aud: SITE, cnf: { jwk: agent.pub }, task: { type: "reserve", resource: "court-3" }, limits: { maxActions: 1 }, iat: now, nbf: now, exp: now + 600, jti: "j1" };
    const token = await vc.issue(claims as never, { _sd: ["limits"] } as never, { header: { jwk: principal.pub } });
    const signed = await signRequest(post(`${SITE}/reserve`, {}), { mandate: token, agentKey: agent.priv });
    expect(result(await verifyRequest(signed, { origin: SITE }, { requireTask: { type: "reserve", resource: "court-3" } }, memoryStore()))).toBe("MANDATE_MALFORMED");
  });
});

describe("nested disclosure markers", () => {
  it("are refused wherever they appear in the payload", async () => {
    const { hasDisclosureMarkers } = await import("../src/util.js");
    expect(hasDisclosureMarkers({ task: { type: "reserve", _sd: ["x"] } })).toBe(true);
    expect(hasDisclosureMarkers({ task: { params: { slots: [{ "...": "digest" }] } } })).toBe(true);
    expect(hasDisclosureMarkers({ cnf: { jwk: { _sd_alg: "sha-256" } } })).toBe(true);
    expect(hasDisclosureMarkers({ task: { type: "reserve", resource: "court-3", params: { slot: "S1", list: [1, { a: 2 }] } } })).toBe(false);
    // Deep but ordinary JSON is not refused, and a marker at the bottom is still found.
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 60; i++) deep = { next: deep };
    expect(hasDisclosureMarkers({ task: { params: deep } })).toBe(false);
    let marked: Record<string, unknown> = { _sd: ["x"] };
    for (let i = 0; i < 60; i++) marked = { next: marked };
    expect(hasDisclosureMarkers({ task: { params: marked } })).toBe(true);
  });
});
