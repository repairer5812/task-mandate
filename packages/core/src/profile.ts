// Wire names (claims, header, vct, JOSE values, signature components) live only in this file.

/** Credential type and the HTTP header that carries a mandate. */
export const PROFILE = { vct: "urn:task-mandate:v0", header: "agent-mandate" } as const;

/**
 * Stricter profile. v0 verifiers from 0.2.0 do not accept this `vct`.
 * The header name stays `PROFILE.header`.
 */
export const PROFILE_V1 = { vct: "urn:task-mandate:v1" } as const;

/** Claim names inside a mandate. */
export const CLAIM = { vct: "vct", iss: "iss", sub: "sub", aud: "aud", cnf: "cnf", jwk: "jwk", task: "task", type: "type", resource: "resource", params: "params", limits: "limits", maxActions: "maxActions", iat: "iat", nbf: "nbf", exp: "exp", jti: "jti", tid: "tid", tend: "tend", pa: "pa", tbeg: "tbeg" } as const;

/** JOSE header names and the required `typ` and `alg` values. */
export const JOSE = { typ: "typ", alg: "alg", kid: "kid", jwk: "jwk", typValue: "dc+sd-jwt", algValue: "EdDSA" } as const;

/** `typ` of a person attestation. */
export const PERSON = { typ: "person-attestation+jwt" } as const;

/** Signature component names a request must cover. */
export const COMPONENT = { method: "@method", authority: "@authority", path: "@path", query: "@query", mandate: PROFILE.header, contentDigest: "content-digest" } as const;

/** Prefix of `iss`. The rest is the principal key thumbprint. */
export const ISSUER_PREFIX = "urn:jwk-thumbprint:sha-256:";

/** Signature tag required on agent requests. */
export const SIGNATURE_TAG = "web-bot-auth";

/** Maximum signature age, in seconds. */
export const SIGNATURE_MAX_AGE_SEC = 300;

/**
 * Pilot online profile. v0 verifiers do not accept this `vct`.
 * Wire names for the pilot live here, with the v0 names above.
 */
export const ONLINE_PROFILE = { vct: "urn:task-mandate:pilot:online:1", discovery: "/.well-known/task-mandate", schemaVersion: 1 } as const;

/** Claim names added by the pilot profile. Shared claims stay in `CLAIM`. */
export const ONLINE_CLAIM = { authorityId: "authority_id", requiredConstraints: "required_constraints", statusUrl: "status_url", jwksUri: "jwks_uri", schemaUrl: "schema_url" } as const;

/** Required constraint identifiers the pilot understands. Unknown values are rejected. */
export const ONLINE_CONSTRAINT = { state: "urn:task-mandate:pilot:constraint:online-state", schema: "urn:task-mandate:pilot:constraint:task-schema", budget: "urn:task-mandate:pilot:constraint:budget" } as const;

/** The one task type in the first pilot. */
export const ONLINE_TASK = { reserve: "urn:example:workforce:reserve:v1" } as const;

/** JSON fields of a pilot reservation body. `slot` and `seats` are also `task.params` names. */
export const ONLINE_BODY = { facility: "facility", slot: "slot", seats: "seats", operationId: "operationId" } as const;

/** Relative pilot paths. Discovery advertises these; clients still pin the origin themselves. */
export const ONLINE_PATH = { tasks: "/pilot/v1/tasks", reservations: "/pilot/v1/reservations", chunks: "chunks", revoke: "revoke", audit: "/pilot/v1/audit" } as const;

/** `version` in a pilot error body. */
export const ONLINE_ERROR_VERSION = 1;

/** Public JWK members the pilot accepts. A private field is rejected. */
export const ONLINE_JWK = { kty: "OKP", crv: "Ed25519" } as const;
