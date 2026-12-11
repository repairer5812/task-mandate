# Pilot profile `urn:task-mandate:pilot:online:1`

This profile is an M1 experiment for one site and one reservation task. It does not change the v0 profile `urn:task-mandate:v0`. A v0 verifier still returns `MANDATE_MALFORMED` for this `vct`. v0 `Store`, `verifyRequest`, reason codes, the Hono refund rule, CLI `tm stop`, and the presentation demo are unchanged.

Revocation takes effect when this site commits the task row. A positive status cache is not used. If the store cannot confirm state, the write is refused with `503 STATUS_UNAVAILABLE`. The site does not fall back to the v0 path.

## Signed claims

Every pilot mandate is an SD-JWT VC (`typ` `dc+sd-jwt`) and includes:

- `vct` = `urn:task-mandate:pilot:online:1`
- `authority_id`
- `required_constraints`, containing every constraint the operator enforces
- `iss`, `sub`, one `aud`, `cnf.jwk`
- `task.type`, `task.resource`, `task.params`
- `limits.maxActions`, `tid`, `tbeg`, `tend`, `jti`, `iat`, `nbf`, `exp`, `pa`

The reservation task type is `urn:example:workforce:reserve:v1`. Its params are exactly `slot` and `seats`. The reservation body is UTF-8 JSON with exactly `facility`, `slot`, `seats`, and `operationId`. `operationId` is the idempotency key and is part of the signed body.

`limits.maxActions` and `task.params.seats` are safe integers from 1 through 1,000,000. Any other value is `MANDATE_MALFORMED`. The body's `seats` has the same bound, and any other value is `REQUEST_INVALID`.

The known constraints are:

- `urn:task-mandate:pilot:constraint:online-state`
- `urn:task-mandate:pilot:constraint:task-schema`
- `urn:task-mandate:pilot:constraint:budget`

A missing required constraint, or a constraint outside this set, is `CONSTRAINT_UNSUPPORTED`. A constraint value that is not a string is `MANDATE_MALFORMED`. `status_url`, `jwks_uri`, and `schema_url` are not fetched and do not choose trust.

Public agent and issuer keys are `kty=OKP`, `crv=Ed25519`, with `x` and no private member (`d`, `p`, `q`, `dp`, `dq`, `qi`, `k`).

## Store

`OnlineStoreV1` is required. A value that implements v0 `claimNonce`, `consumeAction`, `refundAction`, or `claimPersonSlot` is `CONFIG_INVALID` at setup, including a hybrid object that also has the pilot methods.

The methods are `registerTask`, `registerChunk`, `admit`, `revokeTask`, `readTask`, `commitReservation`, and `releaseReservation`. `admit` may reserve one unit of budget and store a pending receipt. It does not take a seat. `commitReservation` takes the seat and confirms the receipt in the same database transaction, or aborts the receipt and releases that budget once. A later or repeated release does not change another task.

`admit` also limits each task. A task may hold at most `maxNoncesPerTask` live nonces, and a new nonce past that count is `LIMIT_EXCEEDED`. A task may have at most `maxActions` × 8 receipts in any state, and a new `operationId` past that count is `LIMIT_EXCEEDED`. A repeated `operationId` still returns its receipt. When the stored nonces of the site reach `maxNonces`, a new nonce is `STATUS_UNAVAILABLE`.

The store's cleanup aborts a pending receipt once its task end plus clock skew has passed. The abort releases that budget once and appends a `reservation.aborted` entry. A pending receipt whose chunk has expired but whose task has not ended stays pending.

Task state moves from `active` to `revoked` once. A second authorized revoke returns 204 and does not increase the generation. The task key is `(authority_id, aud, iss, tid)`.

## Check order

Verifier, then store. The first failure is the result.

1. Configuration. A v0 store fails here.
2. Missing mandate: `NO_MANDATE`.
3. Declared body length, then mandate header size.
4. Decode and `typ`. Then `vct` (`PROFILE_UNSUPPORTED` on this path).
5. Required claim shape, then constraints, then the issuer signature.
6. `authority_id` against the operator list (`TASK_NOT_ALLOWED` when absent).
7. Optional principal pin: `ISSUER_NOT_TRUSTED`.
8. Person attestation: `PERSON_INVALID`.
9. Mandate `aud` and the request URL origin: `AUD_MISMATCH`.
10. Time window: `NOT_YET_VALID`, `EXPIRED`, `LIFETIME_TOO_LONG`.
11. HTTP signature: `SIG_MISSING`, `KEY_MISMATCH`, `SIG_INVALID`, `BODY_TOO_LARGE`.
12. `content-type` and one JSON parse: `REQUEST_INVALID`.
13. Body against the signed task: `TASK_NOT_ALLOWED`.
14. Store `admit`: registered task, keys, bound, chunk hash, chunk time, nonce, per-task nonce cap, site nonce cap, idempotency, attempt cap, budget, person slot.

`admit` keeps a live nonce after idempotency, attempt cap, budget, and slot failures. Revocation, a missing task, and the two nonce caps are decided before the nonce is stored. The same `operationId` and content returns the existing receipt and does not spend again. Different content for that `operationId` is `409 IDEMPOTENCY_CONFLICT`.

## HTTP

| Status | Codes |
| --- | --- |
| 400 | `REQUEST_INVALID` |
| 401 | `NO_MANDATE`, `AUTH_REQUIRED` |
| 403 | profile, signature, time, task, budget, and slot codes above |
| 404 | `NOT_FOUND` |
| 409 | `IDEMPOTENCY_CONFLICT` |
| 429 | `RATE_LIMITED` |
| 503 | `STATUS_UNAVAILABLE` |

Error JSON is `version`, `code`, and `request_id`. An agent credential on a management route is 401. A task belonging to someone else and a missing task are both 404 after the caller is authenticated. Management authorization is the owner `(pa.iss, pa.sub)` or the trusted issuer for that owner and site. Discovery is `GET /.well-known/task-mandate`. The verifier does not fetch it.

The owner page distinguishes local renewal stop, committed revocation, a confirmed reservation, and a result that still needs to be read back. A lost or timed-out revoke response is not shown as committed. Lookup uses the same 8 second limit. A revoked task that also has a confirmed receipt shows both labels. The page shows its verified audit label only when the response agrees with the signed entries: the task number and the origin match the page, the entry list is not empty, every entry names that task and origin, the status is `revoked` exactly when a `task.revoked` entry exists, and the confirmed receipts are exactly the `reservation.confirmed` entries. Anything else is shown as a mismatch.

## Signed receipts and Merkle audit log

Every state commit in `task.registered`, `reservation.confirmed`, `reservation.aborted`, and `task.revoked` appends a signed leaf to an RFC 9162 append-only SHA-256 Merkle tree in the same SQLite transaction (`online_audit_log`). Each leaf combines a per-task sequence link (`taskSeq`, `prevTaskHash`) with a global tree leaf index and an Ed25519 site signature.

- `POST /pilot/v1/reservations` and `POST /pilot/v1/reservations/:receiptId/commit` include `proof` (`entry`, `inclusion`, `treeHead`) when returning a `confirmed` or `aborted` outcome. This includes a repeated request for an `operationId` that is already confirmed or aborted.
- `GET /pilot/v1/tasks/:taskRef` includes `audit`, `proofs`, `treeHead`, and `auditPublicKey` for that task only, keeping other accounts private while allowing O(log N) Merkle inclusion verification and per-task chain verification in the browser or CLI.
- `GET /pilot/v1/audit/head` returns the current signed tree head, the public key, `auditPublicKeys`, and `auditKeys`, without user or task identifiers.
- `GET /pilot/v1/audit/consistency?from=<n>&to=<m>` returns an O(log N) RFC 9162 consistency proof between two tree sizes.
- `GET /pilot/v1/audit/proof/:leafIndex` returns the entry and inclusion proof only to the authenticated owner or trusted issuer of that task (`401` for agent credentials, `404` for other owners).

Discovery and the audit head list `auditKeys`, oldest first. Each item is `{ keyId, publicKey, status, retiredAtTreeSize? }`. `status` is `active` or `retired`. `retiredAtTreeSize` is the tree size when a retired key stopped signing. A client copies these sizes into `AuditPinState.retiredKeys`. `verifyPinnedTreeHead` and `verifyPinnedReceipt` then refuse a head signed by a retired key with a larger tree size, and an entry signed by it at that leaf index or later.

`verifyTaskAuditChain` returns `false` for an empty entry list.
