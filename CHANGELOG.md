# Changelog

## 0.4.0

Published as 0.4.0. Experimental.

Changes that can break an existing deployment:

- With `onePerPerson`, the person slot key includes the canonical JSON of the mandate's `task`. A second mandate with the same `tid` and a different task is `SUPERSEDED`. Slots stored by 0.3.0 use the old key, so a task that holds one is `SUPERSEDED` until that slot expires. Clear person slots when you upgrade.
- `taskMandate` in `@task-mandate/hono` keeps the action spent when the handler returns a 3xx. It refunds on a status of 400 or higher, below 200, or a thrown handler.
- A mandate that carries an SD-JWT disclosure or a key-binding JWT, or whose payload has `_sd`, `_sd_alg`, or an array digest marker anywhere, is `MANDATE_MALFORMED`.
- Profile v1 check V5: a v1 mandate with `task.resource` on a route whose `requireTask` has no `resource` is `RESOURCE_UNCHECKED`. The action is not counted.
- CLI: `tm keygen` and `tm idp keygen` fail when the output file exists, unless `--force` is given. `tm stop` prints the chunk expiry from the task record instead of the output file. A task record written by 0.3.0 has no `subject`. On the next renewal `tm run` recovers it from the last chunk signed by the task's principal key and keeps it in `task.json`; without such a chunk, create the task again.
- Pilot: `handlerSecret` and `sessionSecret` shorter than 32 characters are `CONFIG_INVALID`. `limits.maxActions` and `task.params.seats` above 1,000,000 are `MANDATE_MALFORMED`, and a body `seats` above 1,000,000 is `REQUEST_INVALID`. Key deactivation is `404` for a key id that no task of the calling issuer uses, or that a task of another issuer also uses. A store refuses to open with an audit key that was retired, and refuses to sign new audit leaves or tree heads once another store on the same database has retired its key. Run all processes of one site with the same audit key. A confirmed or aborted receipt whose proof cannot be read is `503 STATUS_UNAVAILABLE`; retry with the same `operationId`. The SQLite pilot store needs `maxNonces` of at least 2, because `maxNoncesPerTask` must be below it.
- `@task-mandate/store-pg`: run `ensurePgSchema` before starting 0.4.0. It adds `audit_tree_size` and `audit_root_hash` to `tm_online_meta`, `task_key` and an index to `tm_online_nonces`, and `retired_at_tree_size` to `tm_online_audit_keys`. On a database written by 0.3.0, `readTreeHead` recomputes the head from the log while the stored size lags. `createPgOnlineStore` now caps nonce rows at `maxNonces` (default 50000), and expired rows count until `cleanup` deletes them.
- A pilot mandate with a disclosure, a key-binding JWT, `_sd`, or `_sd_alg` is `MANDATE_MALFORMED`, as in v0. A pilot database created by 0.3.0 gains its new columns on open.
- `@task-mandate/hono` accepts `hono` from 4.13.21 up to, but not including, 6. The repository builds and tests with Hono 5.0.1.
- `@task-mandate/core` depends on `web-bot-auth` 0.3.0, `http-message-sig` 0.4.0, `jsonwebkey-thumbprint` 0.2.0, `structured-headers` 2.1.1, and `@sd-jwt/core` and `@sd-jwt/sd-jwt-vc` 0.25.1.

Other changes:

- The nonce TTL is one second longer in the v0 verifier and the pilot, so a replay in the last accepted second of a signature is `REPLAY`.
- `taskMandate` also refunds when the app's `onError` answers a handler error, whatever status it returns.
- CLI: `keygen` and `idp keygen` link the new file into place, so two runs at once cannot replace each other's key. `--task` and `--resource` refuse C0, DEL, and C1 control characters.
- Release check: the audit fails on a non-zero exit, and the packed install ignores pnpm's `npm_config_*` settings and install scripts.
- `clientAddressKey` in `@task-mandate/core` keys an IPv4 address as is and an IPv6 address by its /64 prefix. The default `rateLimitKey` of `taskMandate` and `taskMandateOnline` uses it on `cf-connecting-ip`. Trust that header only behind Cloudflare.
- `memoryStore()` sweeps expired nonces and actions at most once per second. Each lookup still checks the expiry of the row it reads.
- [SPEC section 5](docs/SPEC.md#5-request-signing) states the position on `draft-ietf-webbotauth-httpsig-protocol-01` and the `Signature-Agent` header.
- Agent: `mandatedFetch` honors the caller's `AbortSignal`. The request that `signRequest` returns keeps the input signal and does not follow redirects. `registerOnlineRenewal` accepts a function for `stopped` and reads it again after signing, so a stop during signing registers no chunk.
- CLI: `tm issue` and `tm delegate` take `--profile v1`. `tm issue --profile v1` with `--max-actions` adds a random task ID and sets the task end to the mandate expiry. The copy of the principal key under `TM_HOME` is deleted by `tm stop` and when `tm run` ends the task. While it exists, programs running under the same OS account can read it ([packages/cli/README.md](packages/cli/README.md#key-storage)). `--task` and `--resource` refuse control characters. A key file that is not JSON is reported by file name only. An existing `TM_HOME` keeps its mode. `tm run` checks a reread person attestation against the site, the first chunk's `sub`, and the principal key. Stale lock cleanup lets only one process into the lock, and a wait over 5 seconds prints the holder's pid.
- Pilot: a full rate-limit key map sends new keys to one shared overflow window instead of refusing them. Requests from an authenticated owner or issuer skip the rate limiter. `/v0/reserve` is rate limited. Each task may hold at most `maxNoncesPerTask` live nonces and `maxActions` × 8 receipts. The owner page shows its verified label only when the task response agrees with the signed entries, and `verifyTaskAuditChain` returns `false` for an empty list. Discovery and the audit head list `auditKeys` with `status` and `retiredAtTreeSize`. `AuditPinState` takes `origin`, `authorityId`, and `retiredKeys`. Cleanup aborts pending receipts after the task end. An SQLite busy or locked error is `503 STATUS_UNAVAILABLE`. `onLog` receives the route pattern as `path`. A repeated `operationId` returns the receipt with its proof. See [docs/profiles/online-v1.md](docs/profiles/online-v1.md) and [docs/INTEGRATION.md](docs/INTEGRATION.md).
- Demo Worker: `/civil/apply` accepts profile v1 only, `/sim` and the public example issue v1, revocation is bound to the task owner's key, and the pages send security headers and a content security policy. A hidden tab stops polling. See [docs/DEMO.md](docs/DEMO.md).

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
