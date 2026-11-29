# M1 acceptance matrix

Date of this audit: 2026-11-27. Updated the same day after the local gaps below were closed and the suite was rerun. Baseline remains `b60aa28e7c6b88d9aae3ed42a17ee996b0177394`. Scope is the approved M1 pilot: one isolated site, reservation type `urn:example:workforce:reserve:v1`, persistent SQLite, and the existing v0 contracts left in place.

The requirement text is the seven documents supplied with the approval: `README.md`, `review.md`, `architecture.md`, `product-plan.md`, `grok-handoff.md`, `sources.md`, and `approval-and-playground-scope.md`. Those files are not in this worktree. `sources.md` said storage, render, and execution checks were outside that review. This file is the later execution record.

Status values:

- `pass`: a test body or the cited code shows the behavior. A test title is not evidence.
- `unverified`: this audit did not run that check. It is not an external blocker.
- `blocked`: a check could not be run. This pass has no blocked row.
- `deferred`: the approved text names the check and withholds the judgment until a number is agreed. It is not a pass, and it is not an external blocker.
- `out of scope`: M2, M3, the proposed Playground, or a follow-on profile the architecture marks optional.

No public push, publish, deploy, production database, real IdP, home setting, or credential read was done. No real reservation, payment, or message was sent. Keys in the tests are ephemeral. The management secret in the fixture is the synthetic string `synthetic-pilot-session`.

## Commands

| Command | Result |
| --- | --- |
| `pnpm exec biome check apps/pilot-site/test/response-arrival.test.ts && pnpm build && pnpm typecheck && pnpm test && pnpm test:worker` | exit 0. One chain, in that order. |
| `pnpm exec biome check apps/pilot-site/test/response-arrival.test.ts` | exit 0. Checked 1 file. |
| `pnpm build` | exit 0. Packages `core`, `agent`, `hono`, `store-conformance`, and `cli` built. `apps/pilot-site` is not in that filter. |
| `pnpm typecheck` | exit 0. `holdServer` accepts `Response \| Promise<Response>`. An earlier typecheck in this pass failed with `TS2322` at `apps/pilot-site/test/response-arrival.test.ts` lines 82 and 126 before that change. The earlier page-pass `TS2322` on a Node `Buffer` body was already fixed and was not repeated. |
| `pnpm test` | exit 0. 57 files, 405 tests. This pass added `management-origin.test.ts`, `response-arrival.test.ts`, `process-contention.test.ts`, `key-incident.test.ts`, `idempotency-http.test.ts`, and `retention-bound.test.ts`. `sqlite-contend.ts` is the child process and is not a test file. `owner-page.browser.test.ts` is included. |
| `pnpm test:worker` | exit 0. 4 files, 47 tests. |
| `pnpm exec biome check apps/pilot-site/src/page.ts apps/pilot-site/test/owner-page.browser.test.ts` | exit 0 in the earlier page pass. Not rerun as its own command in this chain. |

One earlier `pnpm test` failed in `packages/core/test/person-slot.test.ts`: `Promise.all` of two `claimPersonSlot` calls returned `["superseded", "ok"]` where that test expects `["ok", "superseded"]`. `packages/core/src/person-slot.ts` and `packages/core/src/store.ts` are unchanged from the baseline. The same file passed alone, and it passed in the 392-test run. This 405-test run passed that file again (8 tests). Exactly one of the two calls was `ok` in the failed run as well. This audit did not edit that test. It is not evidence of a stable call order.

`apps/pilot-site/test/middleware.test.ts` prints `Error: handler failed after admit`. The assertion is status 500, pending 1, seats 4. `tests/acceptance-civil-log.test.ts` prints `Error: down`. Those are the existing negative paths.

Hono's non-2xx log and the civil log line are expected output from those tests, not a failed command.

## Browser evidence

Tooling used, without adding a dependency or downloading a browser:

- Node module: `~/.local/share/mobile-control/node_modules/playwright` (Playwright 1.63.0)
- Chromium: `~/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome`
- Launch args include `--no-sandbox` and `--disable-dev-shm-usage`
- The Python `playwright` launcher was not used. It cannot import the module.

The test listens on `127.0.0.1` with port 0, then builds `createPilotApp` with that origin. This full-suite run used `http://127.0.0.1:35043`. The page, revoke, and lookup talk to that origin. `finally` closes the browser, the server, and the SQLite handle. The test process exited.

Isolated file: a temp directory under the OS temp dir, `state.sqlite`, opened with `openPilotStore`. Seats are seeded at 4. One confirmed receipt is written through `admit` and `commitReservation` on that same store before any button click. Operation id is `kept-seat`. This is not an external booking system.

The page state is read from `#live`, `#receipts`, and the `on` class. The four cards always contain their labels, so a text search of the whole page is not the check.

Latest `lab/results/m1-e2e/results.json`:

| Step | Screen | DB |
| --- | --- | --- |
| Seed, before clicks | not shown yet | `active`, generation 1, pending 0, confirmed 1, seats 3, receipt `kept-seat` confirmed, `revokedAt` null |
| Invalid session `not-a-session`, button `철회 요청` | HTTP 401. `state-unknown` on. Live text `결과 확인 필요`. Revoked and confirmed cards off. | still `active`, generation 1, confirmed 1, seats 3 |
| Lost revoke: server handled the POST, then the browser request was aborted | Server status 204. Live text `결과 확인 필요`. Revoked card off. | `revoked`, generation 2, confirmed 1, seats 3, receipt still confirmed |
| Button `결과 다시 조회` | Both `state-revoked` and `state-confirmed` on. `state-stop` and `state-unknown` off. Live text `철회 확정. 예약 확정 1건`. Receipt line `kept-seat 예약 확정`. | generation 2, confirmed 1, seats 3 |
| Second revoke, browser receives the response | HTTP 204. Both revoked and confirmed stay on. Same live text. | generation stays 2, seats stay 3, receipt stays confirmed |
| Lookup held for 12 seconds by the test route | Page aborted the read at 8046 ms and showed only `결과 확인 필요`. Receipt list cleared on the page. | generation 2, confirmed 1, seats 3, receipt still confirmed |

Request hosts in that run: `127.0.0.1:35043` only.

Screenshots, overwritten by the last successful browser run:

- `lab/results/m1-e2e/01-invalid-auth.png`
- `lab/results/m1-e2e/02-lost-revoke.png`
- `lab/results/m1-e2e/03-lookup-both.png`
- `lab/results/m1-e2e/04-revoke-204.png`
- `lab/results/m1-e2e/05-lookup-timeout.png`

`03-lookup-both.png` shows the live line `철회 확정. 예약 확정 1건` and the receipt `kept-seat 예약 확정`. `01`, `02`, and `05` show `결과 확인 필요` and no receipt line. `04` shows the same both-state line as `03` after the browser itself received 204.

## Page defect

`apps/pilot-site/src/page.ts` previously had two defects against `product-plan.md` and `docs/profiles/online-v1.md`.

Lookup had no `AbortController`. A hung read could stay in flight. Revoke already aborted at 8 seconds.

`show()` removed `on` from every other card. `paintReceipts` called `show("state-confirmed")` whenever a confirmed receipt existed, after lookup had marked `state-revoked`. A revoked task with a confirmed receipt kept only the reservation highlight.

The page now uses one 8 second abort for lookup and revoke. A non-204, a failed read, or a timeout marks only `결과 확인 필요` and clears the receipt list on the page. It does not say the reservation was cancelled. A 204 keeps a confirmed count already shown by the last successful lookup. A successful lookup of a revoked task with confirmed receipts marks both cards. The static card `갱신 중지` is never given `on`, because this server cannot see `tm stop`. The card text stays on the page. The browser test asserts `stop: false` at every step.

`docs/profiles/online-v1.md` now says lookup uses the same 8 second limit, and a revoked task with a confirmed receipt shows both labels. `docs/SPEC.md` section 15 points at that profile. Sections 1 through 14 were not edited for this page fix. `docs/SPEC.ko.md` points at the same profile.

`apps/pilot-site/test/control-auth.test.ts` still requires the four Korean labels in the HTML. That assertion was not weakened. The file was not edited.

## README.md

| Requirement | Status | Evidence |
| --- | --- | --- |
| Conditional GO is one site, one reservation type, persistent SQL, and atomic revoke, admit, and seat commit. v0 stays. | pass | Pilot routes and `openPilotStore` are file SQLite. Revoke, admit, and `commitReservation` each run in `tx()`. The final `pnpm test` includes the existing v0 suites. |
| Owner revokes from a management screen. Success is shown only after the revoke commit is visible to the page. Later admit and renewal are refused. | pass | Browser: lost 204 is not shown as `철회 확정`. Lookup after the commit shows it. `renewal-race.test.ts` expects `TASK_REVOKED` for a chunk and a reserve after revoke, seats 4. |
| An already accepted reservation is decided by which commit landed first in the same store. A confirmed reservation remains visible on the receipt. | pass | `revoke-race.test.ts`: revoke then admit spends nothing (seats 4). Pending then revoke then commit aborts once (seats 4). Confirmed then revoke keeps seats 3 and the confirmed receipt. Browser lookup shows both labels. |
| A real organization IdP, and interop by a second verifier, are not claimed from test accounts. | out of scope | M2 and M3. The pilot uses `mintTestSession` and `issuePersonAttestation` with ephemeral keys. |
| Approval checkboxes: one site, fail-closed writes, test issuer separate from a later IdP, coding limited to M1, no public deploy in this step. | pass as an input | User message 1575672496437600257, recorded in `approval-and-playground-scope.md`. This audit did not deploy. |
| Review model metadata and `model-evidence.json`. | unverified | Not a runtime behavior of this tree. Not opened in this audit. Not an M1 execution blocker. |
| v0 residual window of 630 seconds, from a 600 second chunk plus 30 second skew, is a design bound for the current profile. | unverified | This audit did not remeasure `docs/SPEC.md` lines 235–255 or `packages/core/src/verify.ts`. The pilot does not apply that cap to a long-lived online task. The review row below records that separation. Not an M1 execution blocker. |

## review.md

The v0 facts in that review (SD-JWT claims, RFC 9421, `verifyRequest` order, `requireTask`, counters, `onePerPerson`, separate store operations, person attestation, Hono refund on non-2xx) are the baseline. This audit treats them as held where the existing tests still pass. It does not restate each line citation as a new measurement.

| Requirement | Status | Evidence |
| --- | --- | --- |
| `tm stop` does not mean the site stored a revoke. `nextRenewal` can still leave an already started write. There is no site acknowledgement inside v0 stop. | pass | `packages/agent/test/online-renew.test.ts` sets `stopped: true` and expects `{ state: "local-stop" }`, `signed === false`, `registered === false`. `packages/agent/src/online-renew.ts` maps reason `stopped` to `local-stop` before `sign`. CLI stop tests in the same full run passed. |
| Do not apply the 630 second cap to every long-lived mandate. | pass | Online task end is the signed `tend`. The pilot verifier does not replace it with 630 seconds. A fresh numeric check of the v0 window was not added. |
| Online writes need a receipt so a late refund is not applied to a live counter with no receipt. | pass | `apps/pilot-site/test/middleware.test.ts`: handler throws after admit, pending stays 1, seats stay 4. `reservation-retry.test.ts`: a late `releaseReservation` on a confirmed receipt leaves seats at 0 and does not change the other task's pending count. |
| Hono v0 still refunds on non-2xx. The online path must not reuse that refund. | pass | Online middleware does not call `releaseReservation` when the handler throws. The v0 refund tests in `tests/acceptance-expiry-refund.test.ts` passed in the same run. |
| Pilot choice is one task, a visible revoke time, the approved limit, and a reservation receipt. Full IAM is no-go. | pass for the pilot, out of scope for IAM | One task type in `issueOnlineMandate` calls from the fixture. No enrollment app was added. |
| Revocation and introspection ideas do not replace the site store order. A positive status read is not an admit. | pass | `GET /pilot/v1/tasks/:taskRef` calls `readTask` only. `control-auth.test.ts` reads status `revoked` at generation 2 and seats stay 4 when no reservation was made. There is no allow cache in `verifyOnlineRequest`. |
| Real IdP registration and a second verifier are entry conditions for later stages. | out of scope | Not implemented. |

## architecture.md

| Requirement | Status | Evidence |
| --- | --- | --- |
| Revocation takes effect when the site commits the row, not when the button is pressed and not when the agent sees the response. | pass | Lost-revoke step: DB generation 2 while the page does not mark `철회 확정`. |
| Profile `urn:task-mandate:pilot:online:1`. v0 verifier rejects that `vct`. The online path requires it. The old route cannot change the pilot resource. | pass | `online-profile.test.ts` expects `verifyRequest` to deny the pilot token with the hand-written code for `online-token-on-v0` (`MANDATE_MALFORMED` in the profile doc). `outage-migration.test.ts` enters `/v0/reserve` once (`legacyHits() === 1`) and seats stay 4. |
| Signed claims listed in the profile are required. `required_constraints` must include the three pilot constraints. Unknown or non-string constraints are rejected. | pass | Profile doc and `openOnlineMandate`. `online-profile.test.ts` rejects a bad constraint set and a private JWK before a seat change. `online-policy.test.ts` expects `CONSTRAINT_UNSUPPORTED` for an extra constraint. |
| Task key `(authority_id, aud, iss, tid)`. Opaque `taskRef`. Owner is `(pa.iss, pa.sub)`. Same bound returns the existing row. A changed bound needs a new task. Revoked tasks are not reactivated. | pass | `registerTask` in `apps/pilot-site/src/store/tasks.ts`. `control-auth.test.ts`: second register is 200 with the same `taskRef`. Neighbor rows with other `aud`, `iss`, or `authority_id` stay `active` generation 1. Re-register after revoke is `TASK_REVOKED` in `renewal-race.test.ts`. |
| Chunk registration stores `jti`, token hash, `nbf`, `exp`. Same `jti` with another hash is rejected. | pass | `renewal-race.test.ts` expects `CHUNK_UNREGISTERED` for a missing `jti` and for a clashing hash. Seats stay 4. |
| Active to revoked is one way. Second authorized revoke is 204 and does not bump generation. | pass | `control-auth.test.ts`: two 204 responses, empty body, read shows generation 2. Browser second revoke stays at generation 2. |
| Keep the revoked row through cleanup. After `tend + skew`, the old token cannot register or admit. | pass | `renewal-race.test.ts` moves the clock by 90_000_000 ms, calls `cleanup(30)`, then expects `TASK_REVOKED` for admit, `registerTask`, and `registerChunk`. Seats stay 4. `retention-bound.test.ts` uses a 60 second chunk, moves the clock by 120_000 ms, calls `cleanup(30)`, and still has the task row, the journal row, and `TASK_REVOKED` from `admitDirect`. A later jump of 90_000_000 ms and another `cleanup(30)` leaves generation 2 and seats 4. |
| A short chunk `exp`, a claimed `tend`, and a demo reset must not shorten the revoke deadline. After the row is gone, a request is still rejected. Deleting the row is allowed and is not required. | pass | `cleanup` deletes expired nonces and chunks only (`online-store.ts`). It leaves `online_tasks` and `online_journal`. There is no demo-reset route. `retention-bound.test.ts`: the same `tid` with `taskEnd` at NOW+3_600_000 is 403 `TASK_NOT_ALLOWED`, and the stored `tend` stays. After the task row, budget, and chunks are deleted and the journal row remains, HTTP register and HTTP reserve are 403 `TASK_REVOKED`. A different `tid` (`task-2`) registers 201. Seats stay 4. `registerTask` returns `TASK_REVOKED` before `activateNewKeys` when the row is missing and `journalRevoked` is true. |
| Chunk-only cancel. | out of scope | The architecture marks it optional. The pilot revoke is the whole task. |
| A key incident blocks a new `tid` that continues the same principal, agent, or binding. An already inactive key stays inactive. | pass | `key-incident.test.ts`. An inactive principal makes a new `tid` return 403 `KEY_INACTIVE`. The old task stays revoked at generation 2. A pending commit on the sibling task aborts. A later admit is `KEY_INACTIVE`. Seats stay 4. `online_keys.active` stays 0. A new principal with the still-active agent registers 201. An inactive agent blocks a new principal that reuses `world.agent`. An inactive binding blocks the same principal's new `tid`. A new principal and a new agent register 201. `activateNewKeys` returns false before it inserts the other key rows when any of the three ids is already inactive. IdP incident notices stay M2. |
| Admit checks task, keys, bound, chunk hash, chunk time, nonce, idempotency, budget, then person slot. It reserves one budget unit and does not take a seat. A live nonce remains after a later reject. | pass | `apps/pilot-site/src/store/admit.ts` order. Conformance and reservation tests observe pending counts before commit. `online-policy.test.ts` leaves pending 0 and seats 4 when the verifier rejects before admit. |
| Positive status cache TTL is 0. | pass | No allow cache in the verifier. After revoke, the next admit is `TASK_REVOKED` in `revoke-race.test.ts`. |
| `commitReservation` checks generation, keys, and time, then decrements the seat and confirms the receipt in one transaction. Stale or failed seat update aborts once. | pass | `apps/pilot-site/src/store/reservations.ts`. `revoke-race.test.ts` pending-then-revoke aborts once. Confirmed-then-revoke keeps the seat. Last-seat case in `reservation-retry.test.ts`: one confirmed, one aborted, seats 0. A repeated release of the confirmed receipt does not restore the seat. |
| Same `operationId` and content with a new nonce returns the same receipt and does not spend again. Different content is 409 `IDEMPOTENCY_CONFLICT`. | pass | `reservation-retry.test.ts` still uses `admitDirect` with `hash-a` then `hash-b` and expects `IDEMPOTENCY_CONFLICT`, http 409, pending 1, seats 4. Its HTTP retry of an identical reservation still returns the same `receiptId` at 200. `idempotency-http.test.ts` posts one reservation, then a second `DatabaseSync` sets `online_receipts.content_hash` and runs `PRAGMA wal_checkpoint(PASSIVE)`. A new-nonce signed POST of the same body is 409 `IDEMPOTENCY_CONFLICT`, with `ONLINE_ERROR_VERSION` and a non-empty `request_id`. Replaying that nonce is 403 `REPLAY`. Pending stays 0, confirmed stays 1, seats stay 3. The same `operationId` with `seats` 2 is 403 `TASK_NOT_ALLOWED`, and seats stay 3. A policy-valid body is exactly `facility`, `slot`, `seats`, and `operationId`, so two accepted bodies of one mandate share one canonical hash. `reservationAllowed` still runs before `admit`. |
| Unknown results are not refunded before receipt reconciliation. | pass | `reservation-retry.test.ts` leaves pending 1 and seats 4 until `releaseReservation`, and the other task's pending stays 1. |
| Renewal uses the same active check. A chunk registered just before revoke is refused at admit. Local signing is not the same as a site-accepted renewal. | pass | `renewal-race.test.ts`: revoke then chunk is refused. A delivered chunk after revoke is `TASK_REVOKED` and seats stay 4. Changed renewal fields are `TASK_NOT_ALLOWED`. |
| Management authority is the owner `(pa.iss, pa.sub)` or the trusted issuer for that owner and site. An agent mandate is 401. Another owner and a missing task are the same 404. | pass | `control-auth.test.ts`: missing session 401. Agent header on an existing task and on a missing task are both 401 `AUTH_REQUIRED`. Stranger, wrong issuer audience, and missing task are 404 with the same code and a non-empty `request_id`. Issuer session and owner session each get 204. |
| Browser changes check session, origin, and CSRF. | pass | The management credential is an `Authorization` bearer from `mintTestSession`. The page sends that header from the typed field. Responses set no cookie. For this session, CSRF is covered because a browser does not attach that bearer on a cross-site request, and `originAllowed` rejects a presented origin other than the site (`apps/pilot-site/src/http.ts`). A missing `Origin` stays allowed for a non-browser caller. Without the bearer, `managementActor` still has no session. `management-origin.test.ts`: `Origin: https://evil.example` on create, chunk register, owner revoke, and issuer revoke is 401 `AUTH_REQUIRED`. Create inserts no task and sets no cookie. The chunk count stays 0. Revoke leaves `active` generation 1. GET with that origin is 200. A bearer with no `Origin` registers 201 and sets no cookie. A second token is the control for a cookie session. This session is not a cookie, and `control-auth.test.ts` does not require one. None was added. |
| Discovery `GET /.well-known/task-mandate` is static. `status_url`, `jwks_uri`, and `schema_url` are not fetched. | pass | `control-auth.test.ts` expects `schema_version` 1, the site origin, and `authority_id`. `online-profile.test.ts` stubs `globalThis.fetch`, expects `lookups === 0` and `fetched` equal to `[]`. |
| Reservation body is UTF-8 JSON with `facility`, `slot`, `seats`, `operationId`, parsed once. Error JSON is `version`, `code`, `request_id`. | pass | Profile and `pilotError`. `online-policy.test.ts` expects `REQUEST_INVALID` for `{`. `control-auth.test.ts` checks `ONLINE_ERROR_VERSION` on 401 and 404 bodies. |
| HTTP statuses: 400, 401, 403, 404, 409, 503 as in the profile. 429 when the caller exceeds a quota. | pass for the named codes. deferred for 429 | The named codes are returned by `onlineHttpStatus` and observed above, including 409. `BODY_TOO_LARGE` uses the 403 default. Architecture names 429 for excess and asks for a body cap, a per-caller quota, and a queue cap, with no number. The product plan withholds operational fitness until a load budget is agreed. The handoff M1 table has no 429 test. No rate limit was added. |
| Public JWK is OKP Ed25519 with `x` and no private member. `iss`, person `kid`, and agent `keyid` stay in their roles. `aud` and the request origin match. | pass | `online-profile.test.ts` includes the private JWK case. `online-policy.test.ts` expects `AUD_MISMATCH` for the evil origin and for a different mandate `aud`, and `KEY_MISMATCH` before a bad body. |
| One site budget does not spend another site's budget. A shared global budget is a later design. | pass for the split. out of scope for a global budget. | Neighbor tasks in `control-auth.test.ts` stay active. No cross-site atomic budget was added. |
| RAR, RFC 8693 token exchange, and DPoP byte compatibility. | out of scope | Named as follow-on designs in the architecture. No converter was added. |
| Outage closes new sensitive writes. A lost revoke response is reconciled by lookup or retry. Restore replays the revoke journal before writes reopen. | pass | `outage-migration.test.ts`: reserve, chunk, and commit are 503 `STATUS_UNAVAILABLE` while `legacyHits()` stays 0. An agent revoke during the outage is 401. Snapshot, revoke, restore, `holdWrites`, then admit is 503 and read is 503. `replayJournal` then read is revoked, and chunk and admit are `TASK_REVOKED`. Seats stay 4. Browser lost-revoke step matches the screen rule. |
| IdP disconnect, account-status freshness, and monitoring of clock skew, queue depth, and disk. | out of scope | M2 operations. Not instrumented. |
| Online records stay outside v0 CLI task directories. Legacy SQLite `people.finished` stays readable. The two paths do not spend the same seat. | pass | `outage-migration.test.ts` inserts `people.finished` and `readLegacy` returns that displaced entry. Online state is the pilot sqlite file from `mkdtempSync`. Pilot routes do not write the CLI task directory. The handoff names that reader and the isolated file. A CLI directory listing was not run, and it is not an M1 test in the handoff table. |
| Rollback keeps revoke rows and generation. A server that only has v0 keeps refusing the online resource. | pass | Replay test above. `/v0/reserve` does not change pilot seats. |

## product-plan.md

| Requirement | Status | Evidence |
| --- | --- | --- |
| M1 experience: the test user approves task, key, slot, and limit. The agent signs a reservation. The owner revokes and can tell an unsettled receipt from a confirmed one. | pass | Fixture issues `slot` `S1`, `seats` 1, `maxActions` 3. Browser and `revoke-race.test.ts` show confirmed versus aborted or absent receipts. |
| One reservation type, one authority, persistent SQL, authenticated management, two store handles, outage, recovery, v0 regression, and the owner reading the screen. | pass | See the browser section and the conformance, outage, and final `pnpm test` rows. |
| M2 real OIDC tenant, WebAuthn, loss, recovery, departure. | out of scope | No `apps/pilot-enrollment`. |
| M3 two independent verifiers and the same signed vectors. | out of scope | No second implementation. `vectors/online-v1/expectations.json` is still the hand-written code list. It was not regenerated from a passing run. |
| Deploy, KYC, payments, real complaints, global quota, an OAuth exchange server, automatic undo of a finished external job. | out of scope | Not implemented. |
| After revoke: no new admit, no valid renewal, no new seat decrement. An already confirmed receipt remains readable. | pass | `revoke-race.test.ts` and `renewal-race.test.ts` as cited above. Browser lookup returns the confirmed receipt after revoke. |
| maxActions 3, 20 distinct good requests, enough seats: exactly 3 budget reservations. Same nonce at most one admit. Same operation commits at most once. No refund of an unknown result. | pass | `packages/store-conformance/src/online.ts`: 20 calls across `left` and `right`, `results.filter(ok)` length 3, `pending + confirmed === 3`. Same nonce: one `ok`, the other `REPLAY`. HTTP identical retry does not add a second confirmed receipt (`reservation-retry.test.ts`). |
| Outage, restart, lost revoke response, schema rollback: no sensitive write while state is unknown. After recovery, a revoked task does not resume. The lost response can be reconciled from the receipt. | pass | `outage-migration.test.ts` and the browser lookup. Restart is `close`, `restorePilotFile`, and a new `openPilotStore` on the same file. |
| v0 public entry points, CLI, check order, storage, and vectors differ by zero from the approved contract. The old profile cannot modify the online resource. | pass | Final `pnpm test` and `pnpm test:worker`. `tests/acceptance*.test.ts` were not edited in this audit. `/v0/reserve` does not change pilot seats. |
| M2 identity metrics and M3 cross-implementation vectors. | out of scope | Product-plan rows for those stages. |
| Load p95, p99, storage, queue, and 503 rate against an agreed budget. | deferred | The product plan withholds operational fitness when the load budget is unset. No budget number was approved. No pilot load run was added. The v0 bench note in `bench/results/README.md` is not this pilot. This is not an external blocker. |
| The owner can tell `갱신 중지`, `철회 확정`, `예약 확정`, and `결과 확인 필요` apart from the screen. A timed-out revoke is not shown as done. A confirmed reservation is not shown as cancelled. | pass | Browser section. Both cards are on together after lookup. Timeout clears the page highlight and does not change the confirmed receipt or the seat count. |

## grok-handoff.md

Stages 1 through 5 are the M1 work. Stages 6 and 7 are out of scope.

| Requirement | Status | Evidence |
| --- | --- | --- |
| Inputs are this tree, the approved contract, and synthetic data. No private keys, real accounts, home settings, remote push, or deploy. | pass | This session stayed in the worktree. Ephemeral keys. No commit was requested and none was made. |
| Reuse existing signature and renewal code. Core does not do I/O. Do not add an optional revoke method on the v0 `Store`. | pass | `signSdJwtVc` and `issuerSignatureMatches` are shared. `assertOnlineConfig` throws `/v0 Store/` for `memoryStore()`, including through `taskMandateOnline` (`online-profile.test.ts`). v0 `Store` in `packages/core/src/store.ts` is not in the diff. |
| Profile doc, discovery, reservation, and error schemas, and the online types, agree on `vct`, claims, constraints, `OnlineStoreV1`, and management authority. | pass | `docs/profiles/online-v1.md`, `contracts/online-v1/*.schema.json`, and the core online modules. Discovery JSON is checked in `control-auth.test.ts`. |
| Online verifier accepts only the new `vct` and the signed required fields. Negative tests for audience, key, body, and task do not need a network. | pass | `online-profile.test.ts` and `online-policy.test.ts`. Policy rejects leave pending 0 and seats 4. |
| `registerTask`, `registerChunk`, `admit`, and `revokeTask` have explicit results. Seat decrement is a separate same-DB commit. Two handles, restart, late refund, and recovery are checked against stored rows. | pass | Store tests cited above. `online-store.conformance.test.ts` uses two `DatabaseSync` handles on one file, in one process. They are not two `memoryStore()` instances. `process-contention.test.ts` is the separate-process check. It spawns `node --import tsx` on `apps/pilot-site/test/sqlite-contend.ts`. One child holds `BEGIN IMMEDIATE`. The other child's `BEGIN IMMEDIATE` waits at least 400 ms. Seats go from 5 to 3. Two commit processes on the last seat return `confirmed` and `aborted`, seats 0, pending 0. Both child pids differ from the parent pid. |
| Register, chunk, reserve, revoke, and receipt read work on the normal routes. The page separates a committed revoke from a lost response. `tm stop` stays local. Online `params` do not go through CLI `TaskRecord` / `issueChunk`. | pass | Route tests plus the browser. `packages/cli/test/online-params.test.ts` expects `issueChunk` to leave `task.params` undefined and `issueOnlineMandate` to keep `{ slot: "S1", seats: 1 }`. |
| Named M1 files and the expectations in the handoff table. | pass | The named files were not edited to pass. The bodies checked above match the table. HTTP 409 is `idempotency-http.test.ts`. Reversed arrival is `response-arrival.test.ts`. |
| `onePerPerson`: one of two concurrent first slots, a limit reject does not move the slot, a displaced pair stays superseded until its own expiry. | pass | `packages/store-conformance/src/online.ts`: one `ok` and one `SUPERSEDED`. After a limit reject, `personState()` is unchanged. After `advance(601)`, the old pair's next admit is `SUPERSEDED`. |
| Response arrival order can reverse without changing the store result. | pass | `revoke-race.test.ts` still awaits revoke and reserve in call order and was not edited. `response-arrival.test.ts` listens on `127.0.0.1` port 0, calls `world.app.fetch`, and holds the bytes after the store commit. Seat commit first: the held reserve is 200, confirmed 1, seats 3, then revoke is 204. The client receives 204 first and 200 second. The row stays revoked, generation 2, confirmed 1, seats 3. Revoke first: the held revoke is 204, then reserve is 403 `TASK_REVOKED`. The client receives 403 first and 204 second. Pending stays 0 and seats stay 4. |
| Parent rechecks build, typecheck, normal tests, and Worker tests. | pass | Command table in this file. The parent had recorded 392 and 47 before this pass. This run is 405 and 47. |
| M2 enrollment tests and M3 `interop/go-verifier` plus a signed vector bundle with public keys, raw bytes, and a signed manifest. | out of scope | Not created. `expectations.json` remains hand-written codes. |

## sources.md

That document lists what the earlier review read and what it did not run. This audit does not repeat those line citations.

| Requirement | Status | Evidence |
| --- | --- | --- |
| Storage, render, and execution were outside that review and needed a later run. | pass | This file, the command table, and the screenshots. |
| Individual package export maps, `@task-mandate/node`, Worker test bodies, the whole demo route set, every vector file, and `scripts/gen-vectors.ts` were outside the provided review set. | pass as regression, not as a new reading of each file | `pnpm test` includes `tests/vectors.test.ts` (37) and the node package tests. `pnpm test:worker` is 47. `pnpm vectors` was not run, so `expectations.json` was not rewritten. |
| External RFC and product pages were not re-fetched by the reviewer, and they are not the pilot's normative text. | out of scope | This audit did not open those URLs. The pilot contract used here is the seven documents plus `docs/SPEC.md` section 15 and `docs/profiles/online-v1.md`. |

## approval-and-playground-scope.md

| Requirement | Status | Evidence |
| --- | --- | --- |
| M1 approved in message 1575672496437600257: one site, one isolated reservation type, persistent state, atomic revoke and reservation commit, v0 preserved. | pass | Implemented as this pilot. Parent verification plus this run. |
| Real organization IdP, an independent second service, and production deploy stay later. | out of scope | Not done. |
| The proposed Playground is a separate site for try-it, bring-your-client, and copy-to-my-site. It is not part of this approval. | out of scope | No Playground app. The owner page is the M1 revoke screen, not those three flows. |
| The presentation demo stays. | pass | `apps/demo-site` and `apps/demo-worker` were not edited for the page fix. Worker tests are 47 passed. |
| Do not treat a browser click as the server decision. The receipt and the database are the record. | pass | Lost revoke: the page says `결과 확인 필요` while the database is already `revoked` at generation 2 with the confirmed receipt unchanged. |

## What remains

No external blocker is open for the local M1 checks in this file.

Deferred, because the approved text sets no number:

- 429, a per-caller quota, and a queue cap. The body cap already exists as 403 `BODY_TOO_LARGE`.
- p95, p99, storage, queue depth, and the 503 rate. The product plan waits for an agreed load budget.

Unverified, and not blockers:

- `model-evidence.json` was not opened. It is not a pilot runtime check.
- The v0 630 second window was not remeasured. The online task uses the signed `tend`.
- A CLI task-directory listing was not run. The pilot file is a separate sqlite path, and the handoff check is the legacy reader.

Still true, and not a defect:

- `갱신 중지` is standing explanation. The page has no signal that `tm stop` happened on a machine.
- The v0 person-slot order assertion flipped once under parallel load. Later full runs, including this 405-test run, passed. Call order is not claimed to be stable. The test was not edited.

Out of scope:

- M2 real organization IdP, incident notices, enrollment, and account-status freshness.
- M3, a second verifier, and a signed interop vector bundle. `vectors/online-v1/expectations.json` stays the hand-written code list.
- RAR, RFC 8693 token exchange, DPoP, chunk-only cancel, and the proposed Playground.
