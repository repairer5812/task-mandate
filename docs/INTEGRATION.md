# Integration

English | [한국어](INTEGRATION.ko.md)

How a website connects to this repository. The contract is [SPEC.md](SPEC.md). The pilot contract is [profiles/online-v1.md](profiles/online-v1.md). Published packages are version 0.4.0. The code is experimental research code.

Node.js 22 or later. From a checkout: `pnpm install --frozen-lockfile` and `pnpm build`.

## Which profile

v0 is `urn:task-mandate:v0`. The site verifies the mandate and the request signature locally. `issueMandate`, `verifyRequest`, and `taskMandate` are the v0 entry points. `memoryStore()` or `createPgStore` implements `Store`. A stopped delegation stays usable until the current mandate expires. The quick start is [README.md](../README.md).

v1 is `urn:task-mandate:v1`. Issue it with `issueMandate({ profile: "v1" })`. The default stays v0. The extra checks are in [SPEC.md](SPEC.md) section 16. The same verifier accepts a v0 mandate, and that mandate skips the v1 checks. A route that sets `requireProfile: "v1"` rejects v0 with `PROFILE_MISMATCH`.

The pilot is `urn:task-mandate:pilot:online:1`. It covers one site and the reservation task `urn:example:workforce:reserve:v1`. The store must be `OnlineStoreV1`. Passing a v0 `Store`, including an object that also has the pilot methods, fails setup with `CONFIG_INVALID`. Revocation takes effect when this site commits the task row. A v0 verifier still returns `MANDATE_MALFORMED` for the pilot `vct`.

## v0 with a shared store

```bash
npm i --ignore-scripts @task-mandate/core @task-mandate/hono @task-mandate/store-pg pg
```

`@task-mandate/store-pg` does not import `pg`. Call `ensurePgSchema` before the store. It creates the v0 tables and the pilot tables. `schema`, when set, must match `^[A-Za-z_][A-Za-z0-9_]*$`. Timestamp columns are `BIGINT`.

```ts
import { Pool } from "pg";
import { taskMandate, type MandateEnv } from "@task-mandate/hono";
import { createPgStore, ensurePgSchema } from "@task-mandate/store-pg";
import { Hono } from "hono";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await ensurePgSchema(pool);
const store = createPgStore(pool, { keyPrefix: "court" });

const app = new Hono<MandateEnv>();
app.post(
  "/reserve",
  taskMandate({ origin: "https://court.example", store })({ requireTask: { type: "reserve", resource: "court-3" } }),
  (c) => c.json({ ok: true }),
);
```

`keyPrefix` isolates rows that share one database. `options.now` may return a `Date` or Unix epoch milliseconds. `store.cleanup(nowSec)` deletes expired nonces and action rows and prunes person slots.

One process can use `memoryStore()`. More than one process needs a shared `Store` that passes `@task-mandate/store-conformance`. `createPgStore` is that shared v0 store.

`taskMandate` accepts an optional `rateLimiter` with `hit(key, now) => Promise<boolean>`. The check runs before `verifyRequest`. `false` returns 429 and `{ decision: "deny", code: "RATE_LIMITED", error: "rate-limited" }`. `verifyRequest` does not emit `RATE_LIMITED`. With no limiter, the request continues to verification. `rateLimitKey` defaults to `clientAddressKey` of the `cf-connecting-ip` header: an IPv4 address as is, an IPv6 address by its /64 prefix, and `"unknown"` when the header is absent. Only Cloudflare sets this header reliably. Behind any other proxy a client can set it, so pass your own `rateLimitKey`.

The PostgreSQL tests in `packages/store-pg` run in CI against PostgreSQL 17. Locally they run when `TEST_PG_URL` is set and skip when it is unset.

## Pilot on PostgreSQL

`createPgOnlineStore` requires `auditPrivateKey`, an Ed25519 private JWK. The key is checked before the first query. A missing or unusable key is `CONFIG_INVALID`. Keep the private key outside the repository.

```ts
import { taskMandateOnline, type OnlineEnv } from "@task-mandate/hono";
import { createPgOnlineStore, ensurePgSchema } from "@task-mandate/store-pg";
import { Hono } from "hono";

await ensurePgSchema(pool);
const store = createPgOnlineStore(pool, {
  auditPrivateKey,
  origin: "https://court.example",
  authorityId: "auth-1",
  seats: { "room-3": { S1: 4 } },
});

const app = new Hono<OnlineEnv>();
app.post("/pilot/v1/reservations", taskMandateOnline({
  origin: "https://court.example",
  authorityIds: ["auth-1"],
  personIssuers,
  store,
}), async (c) => {
  const pending = c.get("onlineReceipt");
  const committed = await store.commitReservation({ receiptId: pending.receiptId });
  if (!committed.ok) return c.json({ version: 1, code: committed.code }, committed.httpStatus);
  return c.json(committed.value, committed.value.status === "confirmed" ? 200 : 202);
});
```

`taskMandateOnline` admits the request and stores a pending receipt. It does not take a seat. The handler calls `commitReservation` or `releaseReservation`. A handler error or a non-2xx response does not release the reservation. `seats` may also be an array of `{ facility, slot, capacity }`.

`listAuditPublicKeys` returns `{ keyId, publicKey, active, createdAt, retiredAtTreeSize? }` for keys from before and after rotation. On its first operation, a store with a new audit key marks the previously active key retired and sets its `retiredAtTreeSize` to the leaf count at that moment. `setKeyActive(keyId, active)` changes a key only when a stored task uses that key id. It does not check who asks, so the caller authorizes the request. `cleanup(nowSec, skewSec)` removes expired online nonces, chunks, and person rows, and aborts pending receipts whose task end plus `skewSec` has passed. Each abort releases its budget once and appends a `reservation.aborted` audit entry. Tasks, the revoke journal, and the audit log stay.

`maxNonces` defaults to 50000 and caps the nonce rows of the site. At the cap a new nonce is `503 STATUS_UNAVAILABLE`. Expired rows count until `cleanup` deletes them, so run `cleanup` on a schedule. `maxNoncesPerTask` defaults to the smaller of 1024 and `maxNonces - 1`. It must be a positive integer below `maxNonces`, or the store is `CONFIG_INVALID`. A task with that many live nonces gets `403 LIMIT_EXCEEDED`. A task with `maxActions` × 8 receipts in any state gets `403 LIMIT_EXCEEDED` for a new `operationId`.

`ensurePgSchema` adds the 0.4.0 columns to an existing database with `ADD COLUMN IF NOT EXISTS`: `audit_tree_size` and `audit_root_hash` on `tm_online_meta`, `task_key` on `tm_online_nonces` with an index, and `retired_at_tree_size` on `tm_online_audit_keys`. Each audit append stores the new tree size and root, and `readTreeHead` reads them instead of hashing the log. When the stored size differs from the log, as on a database written by 0.3.0, `readTreeHead` recomputes the head from the log. Write transactions run at `READ COMMITTED`.

An optional `rateLimiter` on `taskMandateOnline` runs before `verifyOnlineRequest`. Over the limit, the body is `{ version: 1, code: "RATE_LIMITED", request_id }` and the status is 429. The default `rateLimitKey` is the same as for `taskMandate`.

## Pilot SQLite app in this repository

`apps/pilot-site` is private and is not an npm package entry for `openPilotStore`. `@task-mandate/pilot-site` exports `createPilotApp` from `src/app.ts`. `openPilotStore` is `apps/pilot-site/src/store/online-store.ts`.

```ts
import { personIssuerFromJwks } from "@task-mandate/core";
import { createPilotApp } from "@task-mandate/pilot-site";
import { openPilotStore } from "./store/online-store.js";

const store = openPilotStore("pilot.sqlite", {
  auditKey,
  origin: "https://court.example",
  authorityId: "auth-1",
});
store.seedSeats("room-3", "S1", 4);

const app = createPilotApp({
  origin: "https://court.example",
  authorityId: "auth-1",
  store,
  auditKey,
  handlerSecret: process.env.HANDLER_SECRET ?? "",
  personIssuers: [personIssuerFromJwks("https://idp.example", jwks)],
  resolveActor,
});
```

The second import path is relative to `apps/pilot-site/src`. `allowEphemeralAuditKey` generates a key in memory for tests. Production omits it. `createPilotApp` rejects a store whose `ephemeralAuditKey` is true unless that flag is set. When `auditKey` is passed to both calls, the key id must match.

`handlerSecret` is required and must be at least 32 characters. `allowTestAuth` defaults to false. When it is true, `sessionSecret` is required, at least 32 characters, and different from `handlerSecret`. A shorter secret is `CONFIG_INVALID`. Secret comparison does not stop early when the lengths differ. Test bearer sessions are ignored when test auth is off.

`maxNonces` defaults to 50000 and must be a positive integer. Admit prunes expired nonces. If the live nonce count is still at the cap, the result is `503 STATUS_UNAVAILABLE`. `maxNoncesPerTask` defaults to the smaller of 1024 and `maxNonces - 1`. It must be a positive integer below `maxNonces`, so `maxNonces` must be at least 2. A task with that many live nonces gets `403 LIMIT_EXCEEDED`, and the nonce is not stored. A task with `maxActions` × 8 receipts in any state gets `403 LIMIT_EXCEEDED` for a new `operationId`.

`createPilotApp` sweeps on a timer. `cleanupIntervalSec` defaults to 60 and must be a positive integer. The returned `app.cleanup(nowSec?)` calls `store.cleanup`, which also aborts pending receipts whose task end plus clock skew has passed.

The default limiter allows 200 requests per key per 60 seconds and keeps at most 4096 keys. Expired windows are dropped. A key that arrives while the map is full shares one overflow window of 200 requests per 60 seconds with every other such key. A key that already has a window is not charged to the overflow. The key is `clientAddressKey` of `cf-connecting-ip`: an IPv4 address as is, an IPv6 address by its /64 prefix, and `"unknown"` when the header is absent. The limit runs before signature checks on reservations, commit, audit reads, management routes, and `/v0/reserve`. A request whose caller resolves to an owner or an issuer, through `resolveActor` or a test session, is not counted. Agent and anonymous requests are counted.

`GET /pilot` sets `Cache-Control: no-store` and a content security policy that allows scripts and styles only with a per-response nonce. The page pins `auditPublicKeys`, or `auditPublicKey` when the list is absent, after it checks the signatures. A later head signed by an unpinned key, a different origin or authority, or a smaller tree leaves the previous head in place. The verified label needs a task response that agrees with its signed entries, and an empty entry list is a mismatch ([profiles/online-v1.md](profiles/online-v1.md)). The status element is `#audit-status`.

`onLog`, when set, receives `{ requestId, method, path, status, code? }` for every pilot route. `path` is the route pattern, such as `/pilot/v1/tasks/:taskRef`, so task numbers, receipt ids, and key ids are not logged. A request that matches no route logs its pathname. The callback does not receive the mandate, keys, query string, or secrets. Error JSON uses the same `request_id`.

Any uncaught error, including an SQLite busy or locked error, becomes `503 STATUS_UNAVAILABLE` with the error JSON. The write is refused.

### Routes

| Method and path | Who calls it |
| --- | --- |
| `GET /.well-known/task-mandate` | Public discovery with `auditPublicKeys` and `auditKeys`. Clients still pin origin, authority, and keys themselves. |
| `GET /pilot` | Owner page. |
| `POST /pilot/v1/tasks` | Owner or matching issuer. JSON `{ consent: true, mandate }`. |
| `GET /pilot/v1/tasks/:taskRef` | Authenticated owner or issuer. Includes `audit`, `proofs`, `treeHead`, `auditPublicKey`, and `auditPublicKeys`. |
| `POST /pilot/v1/tasks/:taskRef/chunks` | Owner or matching issuer. JSON `{ mandate }`. |
| `POST /pilot/v1/tasks/:taskRef/revoke` | Owner or matching issuer. `204` on success. A second revoke stays `204` and does not increase the generation. |
| `POST /pilot/v1/reservations` | Agent request. Verified, then committed unless deferred. A repeated `operationId` returns the stored receipt and its proof. |
| `POST /pilot/v1/reservations/:receiptId/commit` | Site handler. Header `x-pilot-handler` must equal `handlerSecret`. |
| `GET /pilot/v1/audit/head` | Public signed tree head, `auditPublicKeys`, and `auditKeys`. |
| `GET /pilot/v1/audit/consistency?from=<n>&to=<m>` | Public consistency proof. `to` may be omitted. |
| `GET /pilot/v1/audit/proof/:leafIndex` | Owner or issuer of that leaf. An agent credential is 401. Another owner is 404. |
| `POST /pilot/v1/keys/:keyId/deactivate` | Issuer whose `aud` equals the app origin, for a key id that a task of that issuer uses. `204`. Any other key id is `404`. |

`personIssuerFromJwks(iss, jwks)` keeps public Ed25519 keys and rejects a document that contains private key fields.

### Callers and headers

`resolveActor` is tried first. A test bearer session is read only when `allowTestAuth` is true. A request that carries `agent-mandate` is an agent actor. Agent actors receive `401 AUTH_REQUIRED` on task management.

`POST /pilot/v1/keys/:keyId/deactivate` sets that mandate key id inactive. The key id must be the principal, agent, or binding key id (`onlineKeyIds`) of a stored task whose owner issuer is the caller. Otherwise the route returns `404 NOT_FOUND` and writes nothing. It does not rotate the audit signing key. `store.rotateAuditKey(privateKeyJwk)` replaces the signer, keeps the older public keys, and records the tree size at rotation on the key it retires. `auditPublicKeys()` is ordered by `created_at`, then `key_id`. Discovery, task read, audit head, consistency, and leaf proof include that list. `auditKeys()` has the same order and adds `status` and `retiredAtTreeSize`. Discovery and audit head include it.

State-changing management posts and reservation commit reject an `Origin` header that is present and different from the configured origin. A missing `Origin` is accepted. `GET /pilot/v1/tasks/:taskRef` does not apply that check.

The reservation body is UTF-8 JSON with `facility`, `slot`, `seats`, and `operationId`. `operationId` is the idempotency key and is part of the signed body. `task.params` are `slot` and `seats`. The same `operationId` and content returns the existing receipt. Different content for that `operationId` is `409 IDEMPOTENCY_CONFLICT`.

`POST /pilot/v1/reservations` commits a pending receipt in the same request. Header `x-pilot-defer` equal to `handlerSecret` leaves the receipt pending. `POST /pilot/v1/reservations/:receiptId/commit` is the later commit.

### Issuing and checking a proof

`issueOnlineMandate` in `@task-mandate/core` signs a pilot mandate. It requires `personAttestation`. The default `requiredConstraints` are the three pilot constraints. `issueMandate` remains the v0 function.

`verifyPinnedTreeHead(pin, head, consistencyProof?)` and `verifyPinnedReceipt(pin, proof, consistencyProof?)` accept a head only when its key is in `pin.pinnedKeys` and the tree does not shrink. The first pin is `{ pinnedKeys }` from `auditPublicKeys`. A larger tree needs the consistency proof from `GET /pilot/v1/audit/consistency`. On failure, keep the previous `lastHead`.

`AuditPinState` also has optional `origin`, `authorityId`, and `retiredKeys`. When `origin` or `authorityId` is absent, the first accepted head sets it. A later head for another origin or authority is refused with `origin-mismatch` or `authority-mismatch`. `retiredKeys` maps a key id to its `retiredAtTreeSize` from `auditKeys`. A head signed by that key with a larger tree size, or an entry signed by it at that leaf index or later, is refused with `retired-key`. A head with the same size and root as `lastHead` but an earlier `at` does not replace `lastHead`. `verifyTaskAuditChain` returns `false` for an empty entry list.

## Demo Worker

The public demo is separate from the pilot app. Pages, limits, and secrets are in [DEMO.md](DEMO.md).

```sh
pnpm deploy:worker
```

This deploys `apps/demo-worker` as the Worker `task-mandate-demo`. The tracked `PERSON_ISSUERS` value is `[]`. With `REQUIRE_PERSON` true, the deployer supplies issuers with `--var`. `SIM_IDP_JWK`, `FACTCHAT_API_KEY`, `SIM_PRESENTER_CODE`, and `RESET_TOKEN` are Worker secrets. They are not committed.

`/sim` can reject a stopped delegation at once with `REVOKED`. The browser checks Merkle inclusion and a tampered proof. `/civil` shows the signed tree head. Nothing on those pages files a real application.
