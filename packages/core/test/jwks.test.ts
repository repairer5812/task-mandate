import { decodeMandateUnverified, issuePersonAttestation, personIssuerFromJwks, TaskMandateError } from "@task-mandate/core";
import { verifyPersonAttestation } from "@task-mandate/core/internal";
import { describe, expect, it } from "vitest";
import { code, decide, ed25519, issue, type KeyPair, NOW, SITE, signed } from "./helpers.js";

const IDP = "https://idp.example";
const SECRET = "test-only-person-secret";
const PRIVATE_FIELDS = ["d", "p", "q", "dp", "dq", "qi", "k"] as const;

function pub(key: KeyPair): JsonWebKey {
  return { kty: key.pub.kty, crv: key.pub.crv, x: key.pub.x };
}

function rsaPublic(): JsonWebKey {
  return { kty: "RSA", n: "modulus", e: "AQAB", alg: "RS256" };
}

function ecPublic(): JsonWebKey {
  return { kty: "EC", crv: "P-256", x: "x-coordinate", y: "y-coordinate" };
}

describe("personIssuerFromJwks", () => {
  it("keeps public Ed25519 keys and ignores other public key types", async () => {
    const first = await ed25519();
    const second = await ed25519();
    const raw = { ...pub(first), alg: "EdDSA", kid: "keep-out", use: "sig" };
    const issuer = personIssuerFromJwks(IDP, { keys: [null, "nope", rsaPublic(), ecPublic(), raw, { ...pub(second), kid: "two" }] });
    expect(issuer).toEqual({ iss: IDP, jwks: [pub(first), pub(second)] });
    expect(raw).toMatchObject({ alg: "EdDSA", kid: "keep-out" });
  });

  it("rejects private material on any JWK object", async () => {
    const key = await ed25519();
    expect(() => personIssuerFromJwks(IDP, { keys: [key.priv] })).toThrow(TaskMandateError);
    expect(() => personIssuerFromJwks(IDP, { keys: [pub(key), { ...rsaPublic(), d: "secret" }] })).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
    for (const field of PRIVATE_FIELDS) {
      expect(() => personIssuerFromJwks(IDP, { keys: [{ ...pub(key), [field]: "secret" }] }), field).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
    }
    expect(() => personIssuerFromJwks(IDP, { keys: [{ ...pub(key), d: undefined }] })).not.toThrow();
  });

  it("rejects a document with no Ed25519 public key and a bad iss or jwks", async () => {
    const key = await ed25519();
    expect(() => personIssuerFromJwks(IDP, { keys: [] })).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
    expect(() => personIssuerFromJwks(IDP, { keys: [rsaPublic(), ecPublic(), { kty: "OKP", crv: "Ed25519", x: "" }] })).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
    for (const iss of ["", " ", " https://idp.example", "https://idp.example "]) {
      expect(() => personIssuerFromJwks(iss, { keys: [pub(key)] }), JSON.stringify(iss)).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
    }
    expect(() => personIssuerFromJwks(undefined as unknown as string, { keys: [pub(key)] })).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
    expect(() => personIssuerFromJwks(IDP, null as unknown as { keys: unknown[] })).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
    expect(() => personIssuerFromJwks(IDP, [] as unknown as { keys: unknown[] })).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
    expect(() => personIssuerFromJwks(IDP, {} as { keys: unknown[] })).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
    expect(() => personIssuerFromJwks(IDP, { keys: "nope" } as unknown as { keys: unknown[] })).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
  });

  it("verifies a person attestation and a mandate with the filtered issuer", async () => {
    const idp = await ed25519();
    const principal = await ed25519();
    const agent = await ed25519();
    const issuer = personIssuerFromJwks(IDP, { keys: [rsaPublic(), pub(idp), ecPublic()] });
    const pa = await issuePersonAttestation({ idpKey: idp.priv, idpIssuer: IDP, secret: SECRET, personId: "person-1", audience: SITE, principalPublicKey: principal.pub, durationSec: 86_400, now: NOW });
    const token = await issue(principal, agent, { personAttestation: pa, durationSec: 600 });
    const config = { requirePerson: true, personIssuers: [issuer] };
    expect(code(await decide(await signed(token, agent.priv), { config }))).toBe("allow");
    const wrong = personIssuerFromJwks(IDP, { keys: [pub(await ed25519())] });
    expect(code(await decide(await signed(token, agent.priv), { config: { ...config, personIssuers: [wrong] } }))).toBe("PERSON_INVALID");
    const payload = decodeMandateUnverified(token)?.payload;
    const checked = await verifyPersonAttestation(String(payload?.pa), { origin: SITE, nowSec: Math.floor(NOW.getTime() / 1000), clockSkewSec: 30, issuers: [issuer], mandateIss: String(payload?.iss), mandateSub: String(payload?.sub), mandateExp: Number(payload?.exp) });
    expect(checked.ok).toBe(true);
  });
});
