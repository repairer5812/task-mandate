import type { PersonSlotClaim } from "@task-mandate/core";
import { advanceAction, applyPersonClaim, digestKey, prunePersonState } from "@task-mandate/core/internal";
import { advisoryLock, assertPool, checkedSchema, epochMillis, num, one, parsePersonState, pref, pruneStoredPeople, tbl, withTx } from "./sql.js";
import type { PgPoolLike, PgStore, PgStoreOptions } from "./types.js";

/** Nonce, action counter, and person-slot store backed by PostgreSQL. */
export function createPgStore(pool: PgPoolLike, options?: PgStoreOptions): PgStore {
  assertPool(pool);
  const schema = checkedSchema(options?.schema);
  const prefix = options?.keyPrefix ?? "";
  const schemaName = schema ?? "";
  const nonces = tbl(schema, "tm_nonces");
  const actions = tbl(schema, "tm_actions");
  const people = tbl(schema, "tm_people");
  const clock = () => epochMillis(options?.now);
  const actionLock = (stored: string) => `v0:action:${schemaName}:${stored}`;
  const personLock = (stored: string) => `v0:person:${schemaName}:${stored}`;

  return {
    async claimNonce(nonce, ttlSec) {
      const stored = pref(prefix, await digestKey(nonce));
      const nowMs = clock();
      const inserted = await pool.query(
        `INSERT INTO ${nonces} AS stored (nonce, expires_at) VALUES ($1, $2)
         ON CONFLICT (nonce) DO UPDATE SET expires_at = EXCLUDED.expires_at
         WHERE stored.expires_at <= $3
         RETURNING stored.nonce`,
        [stored, nowMs + ttlSec * 1000, nowMs],
      );
      return inserted.rows.length === 1;
    },

    async consumeAction(key, max, ttlSec) {
      const stored = pref(prefix, await digestKey(key));
      return withTx(pool, async (client) => {
        await advisoryLock(client, actionLock(stored));
        const nowMs = clock();
        const found = await one(client, `SELECT count, expires_at FROM ${actions} WHERE key = $1 FOR UPDATE`, [stored]);
        const expiresMs = found ? num(found.expires_at) : undefined;
        const live = found && expiresMs !== undefined && expiresMs > nowMs ? { count: num(found.count), expiresAt: Math.floor(expiresMs / 1000) } : undefined;
        const next = advanceAction(live, Math.floor(nowMs / 1000), max, ttlSec);
        const nextExpiresMs = next.row.expiresAt * 1000;
        if (!next.allowed) {
          if (live && expiresMs !== undefined && nextExpiresMs > expiresMs) await client.query(`UPDATE ${actions} SET expires_at = $2 WHERE key = $1`, [stored, nextExpiresMs]);
          else if (found && !live) await client.query(`DELETE FROM ${actions} WHERE key = $1`, [stored]);
          return false;
        }
        await client.query(
          `INSERT INTO ${actions} (key, count, expires_at) VALUES ($1, $2, $3)
           ON CONFLICT (key) DO UPDATE SET count = EXCLUDED.count, expires_at = EXCLUDED.expires_at`,
          [stored, next.row.count, nextExpiresMs],
        );
        return true;
      });
    },

    async refundAction(key) {
      const stored = pref(prefix, await digestKey(key));
      await withTx(pool, async (client) => {
        await advisoryLock(client, actionLock(stored));
        const nowMs = clock();
        const found = await one(client, `SELECT count, expires_at FROM ${actions} WHERE key = $1 FOR UPDATE`, [stored]);
        if (!found) return;
        const count = num(found.count);
        if (num(found.expires_at) <= nowMs || count <= 0) return;
        if (count === 1) {
          await client.query(`DELETE FROM ${actions} WHERE key = $1`, [stored]);
          return;
        }
        await client.query(`UPDATE ${actions} SET count = $2 WHERE key = $1`, [stored, count - 1]);
      });
    },

    async claimPersonSlot(input: PersonSlotClaim) {
      const personKey = pref(prefix, await digestKey(input.personKey));
      const taskKey = pref(prefix, await digestKey(input.taskKey));
      return withTx(pool, async (client) => {
        await advisoryLock(client, personLock(personKey));
        const found = await one(client, `SELECT state FROM ${people} WHERE person_key = $1 FOR UPDATE`, [personKey]);
        const current = found ? parsePersonState(textOrEmpty(found.state)) : undefined;
        const pruned = current ? prunePersonState(current, input.now) : undefined;
        const next = applyPersonClaim(pruned, { taskKey, agentKeyId: input.agentKeyId, taskBegin: input.taskBegin, expiresAt: input.expiresAt, now: input.now, minSwitchSec: input.minSwitchSec });
        await client.query(
          `INSERT INTO ${people} (person_key, state) VALUES ($1, $2)
           ON CONFLICT (person_key) DO UPDATE SET state = EXCLUDED.state`,
          [personKey, JSON.stringify(next.state)],
        );
        return next.result;
      });
    },

    async cleanup(nowSec) {
      const nowMs = nowSec === undefined ? clock() : nowSec * 1000;
      await pool.query(`DELETE FROM ${nonces} WHERE expires_at <= $1`, [nowMs]);
      await pool.query(`DELETE FROM ${actions} WHERE expires_at <= $1`, [nowMs]);
      await pruneStoredPeople(pool, people, personLock, Math.floor(nowMs / 1000));
    },
  };
}

function textOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}
