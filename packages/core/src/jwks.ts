import { TaskMandateError } from "./error.js";
import { normalizePublicJwk } from "./jwk.js";
import type { PersonIssuer } from "./types.js";
import { isRecord } from "./util.js";

const PRIVATE_JWK_FIELDS = ["d", "p", "q", "dp", "dq", "qi", "k"] as const;

function hasPrivateMaterial(value: object): boolean {
  const record = value as Record<string, unknown>;
  return PRIVATE_JWK_FIELDS.some((field) => record[field] !== undefined);
}

function isPublicEd25519(value: object): value is JsonWebKey {
  if (Array.isArray(value)) return false;
  const key = value as JsonWebKey;
  return key.kty === "OKP" && key.crv === "Ed25519" && typeof key.x === "string" && key.x !== "";
}

/** Person issuer whose keys are the public Ed25519 members of a JWKS document. */
export function personIssuerFromJwks(iss: string, jwks: { keys: unknown[] }): PersonIssuer {
  if (typeof iss !== "string" || iss.length === 0 || iss.trim() !== iss) {
    throw new TaskMandateError("CONFIG_INVALID", "iss must be a non-empty trimmed string");
  }
  if (!isRecord(jwks) || !Array.isArray(jwks.keys)) {
    throw new TaskMandateError("CONFIG_INVALID", "jwks.keys must be an array");
  }
  const publicKeys: JsonWebKey[] = [];
  for (const item of jwks.keys) {
    if (typeof item !== "object" || item === null) continue;
    if (hasPrivateMaterial(item)) throw new TaskMandateError("CONFIG_INVALID", "jwks contains private key material");
    if (!isPublicEd25519(item)) continue;
    publicKeys.push(normalizePublicJwk(item));
  }
  if (publicKeys.length === 0) throw new TaskMandateError("CONFIG_INVALID", "jwks has no Ed25519 public keys");
  return { iss, jwks: publicKeys };
}
