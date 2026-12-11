# @task-mandate/store-pg

PostgreSQL `Store` and `OnlineStoreV1` adapter for `task-mandate`. Pass a `pg.Pool`. This package does not import `pg`.

Experimental research implementation (0.4). Not for production.

[Test with an AI agent](https://github.com/repairer5812/task-mandate/tree/main/examples/agent-sandbox) using the public mock API.

## Install

```bash
npm i --ignore-scripts @task-mandate/store-pg @task-mandate/core pg
```

## Schema

`ensurePgSchema(pool, { schema })` creates the v0 tables and the online tables. Timestamp, `leaf_index`, `seq`, and `applied_seq` columns are `BIGINT`. `schema`, when set, must match `^[A-Za-z_][A-Za-z0-9_]*$`.

## Store

`createPgStore(pool, options)` implements nonce claims, action counts, and person slots. `options.now` may return a `Date` or Unix epoch milliseconds. `options.keyPrefix` isolates rows that share one database. `cleanup(nowSec)` deletes expired nonces and action rows and prunes person slots.

```ts
import { Pool } from "pg";
import { createPgStore, ensurePgSchema } from "@task-mandate/store-pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await ensurePgSchema(pool);
const store = createPgStore(pool);
await store.claimNonce("nonce-1", 60);
```

## Online store

`createPgOnlineStore(pool, options)` implements pilot registration, admission, reservation commit and release, and revocation. `options.auditPrivateKey` is required and is checked before the first query. The returned object is an `OnlineStoreV1` plus audit reads:

- `readTreeHead`, `readTaskAudit`, `readReceiptProof`, `readLeafProof`, `readConsistency`
- `listAuditPublicKeys` keeps public keys from before and after rotation
- `setKeyActive`, `setWritesOpen`, `setOutage`, `seedSeats`, `cleanup`

`cleanup(nowSec, skewSec)` removes expired online nonces, chunks, and person rows, and aborts pending receipts whose task end plus `skewSec` has passed. Tasks, the revoke journal, and the audit log stay in place. `maxNonces` (default 50000) caps the stored nonce rows, and expired rows count until `cleanup` deletes them. `maxNoncesPerTask` caps the live nonces of one task. `setKeyActive` changes only a key id that a stored task uses. `listAuditPublicKeys` records carry `retiredAtTreeSize` for a retired key. [docs/INTEGRATION.md](https://github.com/repairer5812/task-mandate/blob/main/docs/INTEGRATION.md#pilot-on-postgresql) has the defaults and the 0.4.0 schema changes.

```ts
const online = createPgOnlineStore(pool, {
  auditPrivateKey,
  origin: "https://court.example",
  authorityId: "auth-1",
});
```

## License

Apache-2.0
