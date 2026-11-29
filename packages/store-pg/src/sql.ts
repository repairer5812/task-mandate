import { TaskMandateError } from "@task-mandate/core";
import { type PersonState, prunePersonState } from "@task-mandate/core/internal";
import type { PgClientLike, PgPoolLike } from "./types.js";

const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Reject schema names that cannot be quoted as a single identifier. */
export function checkedSchema(schema: string | undefined): string | undefined {
  if (schema === undefined || schema === "") return undefined;
  if (!SCHEMA_NAME.test(schema)) throw new TaskMandateError("CONFIG_INVALID", "schema name is invalid");
  return schema;
}

export function assertPool(pool: PgPoolLike | null | undefined): asserts pool is PgPoolLike {
  if (!pool || typeof pool.connect !== "function" || typeof pool.query !== "function") {
    throw new TaskMandateError("CONFIG_INVALID", "pool must provide query and connect");
  }
}

/** Qualified table name. `schema` must already be a safe identifier. */
export function tbl(schema: string | undefined, name: string): string {
  return schema ? `"${schema}"."${name}"` : name;
}

export function pref(prefix: string, value: string): string {
  return prefix === "" ? value : `${prefix}:${value}`;
}

/** `node-postgres` returns `BIGINT` and `COUNT(*)` as strings. */
export function num(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value !== "" && Number.isFinite(Number(value))) return Number(value);
  throw new Error("stored value is not a number");
}

export function text(value: unknown): string {
  if (typeof value === "string") return value;
  throw new Error("stored value is not text");
}

export function epochMillis(now: (() => Date | number) | undefined): number {
  if (!now) return Date.now();
  const value = now();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  throw new TaskMandateError("CONFIG_INVALID", "now() must return a Date or epoch milliseconds");
}

export function parsePersonState(raw: string): PersonState | undefined {
  try {
    const value = JSON.parse(raw) as { current?: PersonState["current"]; displaced?: unknown };
    if (!value || typeof value !== "object" || !Array.isArray(value.displaced)) return undefined;
    const state: PersonState = { displaced: value.displaced as PersonState["displaced"] };
    if (value.current) state.current = value.current;
    return state;
  } catch {
    return undefined;
  }
}

export async function one(client: PgClientLike | PgPoolLike, statement: string, values?: unknown[]): Promise<Record<string, unknown> | undefined> {
  const result = await client.query(statement, values);
  return result.rows[0];
}

export async function advisoryLock(client: PgClientLike, lockKey: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
}

export async function withTx<T>(pool: PgPoolLike, run: (client: PgClientLike) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await run(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection is already closed.
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function withReadTx<T>(pool: PgPoolLike, run: (client: PgClientLike) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const value = await run(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection is already closed.
    }
    throw error;
  } finally {
    client.release();
  }
}

/** Drop expired person slots. One transaction per person, in key order. */
export async function pruneStoredPeople(pool: PgPoolLike, table: string, lockKey: (personKey: string) => string, nowSec: number): Promise<void> {
  const listed = await pool.query(`SELECT person_key FROM ${table}`);
  const keys = listed.rows.map((row) => text(row.person_key)).sort();
  for (const personKey of keys) {
    await withTx(pool, async (client) => {
      await advisoryLock(client, lockKey(personKey));
      const found = await one(client, `SELECT state FROM ${table} WHERE person_key = $1 FOR UPDATE`, [personKey]);
      if (!found) return;
      const parsed = parsePersonState(text(found.state));
      const pruned = parsed ? prunePersonState(parsed, nowSec) : undefined;
      if (!pruned) {
        await client.query(`DELETE FROM ${table} WHERE person_key = $1`, [personKey]);
        return;
      }
      if (pruned !== parsed) await client.query(`UPDATE ${table} SET state = $2 WHERE person_key = $1`, [personKey, JSON.stringify(pruned)]);
    });
  }
}
