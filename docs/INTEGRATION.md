# Integration

English | [한국어](INTEGRATION.ko.md)

How a website connects to this repository. The contract is [SPEC.md](SPEC.md). The pilot contract is [profiles/online-v1.md](profiles/online-v1.md). Published packages are version 0.3.0. The code is experimental research code.

Node.js 22 or later. From a checkout: `pnpm install --frozen-lockfile` and `pnpm build`.

## Which profile

v0 is `urn:task-mandate:v0`. The site verifies the mandate and the request signature locally. `issueMandate`, `verifyRequest`, and `taskMandate` are the v0 entry points. `memoryStore()` or `createPgStore` implements `Store`. A stopped delegation stays usable until the current mandate expires. The quick start is [README.md](../README.md).

v1 is `urn:task-mandate:v1`. Issue it with `issueMandate({ profile: "v1" })`. The default stays v0. The extra checks are in [SPEC.md](SPEC.md) section 16. The same verifier accepts a v0 mandate, and that mandate skips the v1 checks. A route that sets `requireProfile: "v1"` rejects v0 with `PROFILE_MISMATCH`.

The pilot is `urn:task-mandate:pilot:online:1`. It covers one site and the reservation task `urn:example:workforce:reserve:v1`. The store must be `OnlineStoreV1`. Passing a v0 `Store`, including an object that also has the pilot methods, fails setup with `CONFIG_INVALID`. Revocation takes effect when this site commits the task row. A v0 verifier still returns `MANDATE_MALFORMED` for the pilot `vct`.

## v0 with a shared store

```bash
npm i @task-mandate/core @task-mandate/hono @task-mandate/store-pg pg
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

`taskMandate` accepts an optional `rateLimiter` with `hit(key, now) => Promise<boolean>`. The check runs before `verifyRequest`. `false` returns 429 and `{ decision: "deny", code: "RATE_LIMITED", error: "rate-limited" }`. `verifyRequest` does not emit `RATE_LIMITED`. With no limiter, the request continues to verification. `rateLimitKey` defaults to the `cf-connecting-ip` header, or `"unknown"` when that header is absent.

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

`listAuditPublicKeys` keeps public keys from before and after rotation. `cleanup(nowSec, skewSec)` removes expired online nonces, chunks, and person rows. Tasks, the revoke journal, and the audit log stay.

An optional `rateLimiter` on `taskMandateOnline` runs before `verifyOnlineRequest`. Over the limit, the body is `{ version: 1, code: "RATE_LIMITED", request_id }` and the status is 429.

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

`handlerSecret` is required and non-empty. `allowTestAuth` defaults to false. When it is true, `sessionSecret` is required, non-empty, and different from `handlerSecret`. Test bearer sessions are ignored when test auth is off.

`maxNonces` defaults to 50000 and must be a positive integer. Admit prunes expired nonces. If the live nonce count is still at the cap, the result is `503 STATUS_UNAVAILABLE`.

`createPilotApp` sweeps on a timer. `cleanupIntervalSec` defaults to 60 and must be a positive integer. The returned `app.cleanup(nowSec?)` calls `store.cleanup`.

The default limiter allows 200 requests per key per 60 seconds and keeps at most 4096 keys. Expired windows are dropped. A new key is refused while the map is full. The key is `cf-connecting-ip`, or `"unknown"`. The limit runs before signature checks on reservations, commit, audit reads, and management routes.

`GET /pilot` sets `Cache-Control: no-store` and a content security policy that allows scripts and styles only with a per-response nonce. The page pins `auditPublicKeys`, or `auditPublicKey` when the list is absent, after it checks the signatures. A later head signed by an unpinned key, a different origin or authority, or a smaller tree leaves the previous head in place. The status element is `#audit-status`.

`onLog`, when set, receives `{ requestId, method, path, status, code? }` for every pilot route. `path` is the pathname. The callback does not receive the mandate, keys, query string, or secrets. Error JSON uses the same `request_id`.

### Routes

| Method and path | Who calls it |
| --- | --- |
| `GET /.well-known/task-mandate` | Public discovery. Clients still pin origin, authority, and keys themselves. |
| `GET /pilot` | Owner page. |
| `POST /pilot/v1/tasks` | Owner or matching issuer. JSON `{ consent: true, mandate }`. |
| `GET /pilot/v1/tasks/:taskRef` | Authenticated owner or issuer. Includes `audit`, `proofs`, `treeHead`, `auditPublicKey`, and `auditPublicKeys`. |
| `POST /pilot/v1/tasks/:taskRef/chunks` | Owner or matching issuer. JSON `{ mandate }`. |
| `POST /pilot/v1/tasks/:taskRef/revoke` | Owner or matching issuer. `204` on success. A second revoke stays `204` and does not increase the generation. |
| `POST /pilot/v1/reservations` | Agent request. Verified, then committed unless deferred. |
| `POST /pilot/v1/reservations/:receiptId/commit` | Site handler. Header `x-pilot-handler` must equal `handlerSecret`. |
| `GET /pilot/v1/audit/head` | Public signed tree head and `auditPublicKeys`. |
| `GET /pilot/v1/audit/consistency?from=<n>&to=<m>` | Public consistency proof. `to` may be omitted. |
| `GET /pilot/v1/audit/proof/:leafIndex` | Owner or issuer of that leaf. An agent credential is 401. Another owner is 404. |
| `POST /pilot/v1/keys/:keyId/deactivate` | Issuer whose `aud` equals the app origin. `204`. |

`personIssuerFromJwks(iss, jwks)` keeps public Ed25519 keys and rejects a document that contains private key fields.

### Callers and headers

`resolveActor` is tried first. A test bearer session is read only when `allowTestAuth` is true. A request that carries `agent-mandate` is an agent actor. Agent actors receive `401 AUTH_REQUIRED` on task management.

`POST /pilot/v1/keys/:keyId/deactivate` sets that mandate key id inactive. It does not rotate the audit signing key. `store.rotateAuditKey(privateKeyJwk)` replaces the signer and keeps the older public keys. `auditPublicKeys()` is ordered by `created_at`, then `key_id`. Discovery, task read, audit head, consistency, and leaf proof include that list.

State-changing management posts and reservation commit reject an `Origin` header that is present and different from the configured origin. A missing `Origin` is accepted. `GET /pilot/v1/tasks/:taskRef` does not apply that check.

The reservation body is UTF-8 JSON with `facility`, `slot`, `seats`, and `operationId`. `operationId` is the idempotency key and is part of the signed body. `task.params` are `slot` and `seats`. The same `operationId` and content returns the existing receipt. Different content for that `operationId` is `409 IDEMPOTENCY_CONFLICT`.

`POST /pilot/v1/reservations` commits a pending receipt in the same request. Header `x-pilot-defer` equal to `handlerSecret` leaves the receipt pending. `POST /pilot/v1/reservations/:receiptId/commit` is the later commit.

### Issuing and checking a proof

`issueOnlineMandate` in `@task-mandate/core` signs a pilot mandate. It requires `personAttestation`. The default `requiredConstraints` are the three pilot constraints. `issueMandate` remains the v0 function.

`verifyPinnedTreeHead(pin, head, consistencyProof?)` and `verifyPinnedReceipt(pin, proof, consistencyProof?)` accept a head only when its key is in `pin.pinnedKeys` and the tree does not shrink. The first pin is `{ pinnedKeys }` from `auditPublicKeys`. A larger tree needs the consistency proof from `GET /pilot/v1/audit/consistency`. On failure, keep the previous `lastHead`.

## Demo Worker

The public demo is separate from the pilot app. Pages, limits, and secrets are in [DEMO.md](DEMO.md).

```sh
pnpm deploy:worker
```

This deploys `apps/demo-worker` as the Worker `task-mandate-demo`. The tracked `PERSON_ISSUERS` value is `[]`. With `REQUIRE_PERSON` true, the deployer supplies issuers with `--var`. `SIM_IDP_JWK`, `FACTCHAT_API_KEY`, `SIM_PRESENTER_CODE`, and `RESET_TOKEN` are Worker secrets. They are not committed.

`/sim` can reject a stopped delegation at once with `REVOKED`. The browser checks Merkle inclusion and a tampered proof. `/civil` shows the signed tree head. Nothing on those pages files a real application.
