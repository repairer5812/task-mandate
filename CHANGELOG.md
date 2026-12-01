# Changelog

## 0.3.0

Published as 0.3.0. Experimental.

- Profile `urn:task-mandate:v1`. Issue it with `issueMandate({ profile: "v1" })`. The default stays v0. A route that omits `requireProfile` keeps the 0.2.0 checks.
- A v1 mandate with `limits` requires `taskId` and `taskEnd`. A signed v1 token with limits but without `tid` or `tend` is `MANDATE_MALFORMED`.
- On v1, limits without `requireTask` are `LIMITS_UNBOUND`. Present `task.params`, including an empty object, without `checkParams` is `PARAMS_UNCHECKED`. A checker result other than `true` is `TASK_NOT_ALLOWED`. These denials do not consume an action.
- A route may set `requireProfile: "v1"`. Any other profile is `PROFILE_MISMATCH` before the action count.

## 0.2.0

Published as 0.2.0. Experimental.

- Pilot profile `urn:task-mandate:pilot:online:1` for one reservation task. SQLite lives in `apps/pilot-site`. PostgreSQL lives in `@task-mandate/store-pg`. v0 issuance and `verifyRequest` stay as in 0.1.0. See [docs/INTEGRATION.md](docs/INTEGRATION.md) and [docs/profiles/online-v1.md](docs/profiles/online-v1.md).
- Pilot audit log: Ed25519 signed receipts, an RFC 9162 Merkle tree, retained public keys after rotation, and an owner page that pins those keys and refuses a smaller tree.
- The pilot app requires a persistent audit key and a handler secret. Test sessions stay off unless `allowTestAuth` is set. Rate limits run before signature checks. Stored nonces are capped. `GET /pilot` sends a nonce content security policy.
- `taskMandate` and `taskMandateOnline` take an optional `rateLimiter`. A hit over the limit returns 429 before verification.
- The demo Worker can reject a stopped delegation at once with `REVOKED`, check Merkle proofs in the browser, and show a signed tree head on `/civil`. See [docs/DEMO.md](docs/DEMO.md).

## 0.1.0

First release. Experimental.

- Mandates: SD-JWT VCs signed by the principal key, naming one agent key, one website, one task, an expiry, and an optional action limit.
- `verifyRequest` with a fixed check order and reason codes. See [SPEC section 6](docs/SPEC.md#6-verification).
- Action counts that carry across renewed chunks of one task, and `refund()` on an allow decision.
- Person attestations from configured issuers, and an optional one-task-per-person slot.
- `mandatedFetch` and `signRequest` for agents, and the `Renewer` for long tasks.
- `@task-mandate/hono` middleware.
- `tm` CLI for keys, issuing, inspecting, and renewing delegations.
- `@task-mandate/store-conformance` Vitest suite for custom stores.
