import { canonicalJson, type OnlineBound, type OnlineReceipt, TaskMandateError } from "@task-mandate/core";
import { advisoryLock, num, one, pref, tbl, withTx } from "./sql.js";
import type { PgClientLike, PgPoolLike, PgSeatSeed } from "./types.js";

export interface TaskRow {
  taskKey: string;
  taskRef: string;
  bound: OnlineBound;
  status: "active" | "revoked";
  generation: number;
  revokedAt: number | null;
}

export interface OnlineTables {
  meta: string;
  tasks: string;
  chunks: string;
  nonces: string;
  budget: string;
  receipts: string;
  people: string;
  seats: string;
  keys: string;
  journal: string;
  auditKeys: string;
  auditLog: string;
}

export interface OnlineCtx {
  pool: PgPoolLike;
  schema?: string;
  prefix: string;
  origin: string;
  authorityId: string;
  clockSkewSec: number;
  auditPrivateKey: JsonWebKey;
  auditPublicKey: JsonWebKey;
  auditKeyId: string;
  seats: readonly PgSeatSeed[];
  millis: () => number;
  tables: OnlineTables;
  maxNonces: number;
  maxNoncesPerTask: number;
  ready?: Promise<void>;
}

export function taskKeyOf(bound: Pick<OnlineBound, "authorityId" | "aud" | "iss" | "tid">): string {
  return JSON.stringify([bound.authorityId, bound.aud, bound.iss, bound.tid]);
}

export function storedTaskKey(ctx: OnlineCtx, bound: Pick<OnlineBound, "authorityId" | "aud" | "iss" | "tid">): string {
  return pref(ctx.prefix, taskKeyOf(bound));
}

export function nowSec(ctx: OnlineCtx): number {
  return Math.floor(ctx.millis() / 1000);
}

export function tablesFor(schema: string | undefined): OnlineTables {
  return {
    meta: tbl(schema, "tm_online_meta"),
    tasks: tbl(schema, "tm_online_tasks"),
    chunks: tbl(schema, "tm_online_chunks"),
    nonces: tbl(schema, "tm_online_nonces"),
    budget: tbl(schema, "tm_online_budget"),
    receipts: tbl(schema, "tm_online_receipts"),
    people: tbl(schema, "tm_online_people"),
    seats: tbl(schema, "tm_online_seats"),
    keys: tbl(schema, "tm_online_keys"),
    journal: tbl(schema, "tm_online_journal"),
    auditKeys: tbl(schema, "tm_online_audit_keys"),
    auditLog: tbl(schema, "tm_online_audit_log"),
  };
}

/** Lock order: task, nonce, person, seat, then the audit log. */
export function taskLock(ctx: OnlineCtx, taskKey: string): string {
  return `online:task:${ctx.schema ?? ""}:${ctx.prefix}:${taskKey}`;
}

export function nonceLock(ctx: OnlineCtx, nonce: string): string {
  return `online:nonce:${ctx.schema ?? ""}:${ctx.prefix}:${nonce}`;
}

export function personLock(ctx: OnlineCtx, personKey: string): string {
  return `online:person:${ctx.schema ?? ""}:${ctx.prefix}:${personKey}`;
}

export function seatLock(ctx: OnlineCtx, facility: string, slot: string): string {
  return `online:seat:${ctx.schema ?? ""}:${ctx.prefix}:${facility}:${slot}`;
}

export function auditLock(ctx: OnlineCtx): string {
  return `online:audit:${ctx.schema ?? ""}:${ctx.prefix}`;
}

export function keyId(ctx: OnlineCtx, id: string): string {
  return pref(ctx.prefix, id);
}

export async function ensureAuditKey(ctx: OnlineCtx, client: PgClientLike): Promise<void> {
  await advisoryLock(client, auditLock(ctx));
  const sizeRow = await one(client, `SELECT COUNT(*)::bigint AS n FROM ${ctx.tables.auditLog}`);
  const size = sizeRow ? num(sizeRow.n) : 0;
  // A retired key stays retired. Reactivating it would let an old instance erase the rotation point.
  const existing = await one(client, `SELECT active FROM ${ctx.tables.auditKeys} WHERE key_id = $1`, [ctx.auditKeyId]);
  if (existing && existing.active !== true) throw new TaskMandateError("CONFIG_INVALID", "this audit key was retired; configure the current key");
  await client.query(
    `INSERT INTO ${ctx.tables.auditKeys} (key_id, public_key_json, active, created_at) VALUES ($1, $2, TRUE, $3)
     ON CONFLICT (key_id) DO NOTHING`,
    [ctx.auditKeyId, canonicalJson(ctx.auditPublicKey), nowSec(ctx)],
  );
  await client.query(`UPDATE ${ctx.tables.auditKeys} SET active = FALSE, retired_at_tree_size = COALESCE(retired_at_tree_size, $2) WHERE key_id <> $1 AND active = TRUE`, [ctx.auditKeyId, size]);
}

/** Record this process key, then insert configured seats once. */
export function prepare(ctx: OnlineCtx): Promise<void> {
  // One transaction: seats first, then the audit key. Commit takes a seat row and then the audit lock, and this
  // keeps the same order, so neither can wait on the other in a cycle. A refused key rolls the seats back, and a
  // failed seat insert leaves the current key unretired.
  ctx.ready ??= withTx(ctx.pool, async (client) => {
    for (const seat of ctx.seats) {
      await client.query(
        `INSERT INTO ${ctx.tables.seats} (facility, slot, remaining, capacity) VALUES ($1, $2, $3, $3)
         ON CONFLICT (facility, slot) DO NOTHING`,
        [seat.facility, seat.slot, seat.capacity],
      );
    }
    await ensureAuditKey(ctx, client);
  }).catch((error: unknown) => {
    ctx.ready = undefined;
    throw error;
  });
  return ctx.ready;
}

export async function writesOpen(ctx: OnlineCtx, client: PgClientLike): Promise<boolean> {
  const row = await one(client, `SELECT writes_open, outage FROM ${ctx.tables.meta} WHERE id = 1`);
  return !!row && row.writes_open === true && row.outage === false;
}

export function rowToTask(row: Record<string, unknown>): TaskRow {
  const status = textOf(row.status);
  if (status !== "active" && status !== "revoked") throw new Error("stored task status is invalid");
  return {
    taskKey: textOf(row.task_key),
    taskRef: textOf(row.task_ref),
    status,
    generation: num(row.generation),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : num(row.revoked_at),
    bound: {
      authorityId: textOf(row.authority_id),
      aud: textOf(row.aud),
      iss: textOf(row.iss),
      sub: textOf(row.sub),
      tid: textOf(row.tid),
      agentKeyId: textOf(row.agent_key_id),
      principalThumb: textOf(row.principal_thumb),
      taskType: textOf(row.task_type),
      resource: textOf(row.resource),
      params: JSON.parse(textOf(row.params_json)) as Record<string, unknown>,
      maxActions: num(row.max_actions),
      tbeg: num(row.tbeg),
      tend: num(row.tend),
      ownerIss: textOf(row.owner_iss),
      ownerSub: textOf(row.owner_sub),
      constraints: JSON.parse(textOf(row.constraints_json)) as string[],
    },
  };
}

export function rowToReceipt(row: Record<string, unknown>, taskRef: string): OnlineReceipt {
  const status = textOf(row.status);
  if (status !== "pending" && status !== "confirmed" && status !== "aborted") throw new Error("stored receipt status is invalid");
  return { receiptId: textOf(row.receipt_id), taskRef, operationId: textOf(row.operation_id), generation: num(row.generation), status, contentHash: textOf(row.content_hash), facility: textOf(row.facility), slot: textOf(row.slot), seats: num(row.seats) };
}

export async function loadTaskByKey(ctx: OnlineCtx, client: PgClientLike, taskKey: string, forUpdate = false): Promise<TaskRow | undefined> {
  const row = await one(client, `SELECT * FROM ${ctx.tables.tasks} WHERE task_key = $1${forUpdate ? " FOR UPDATE" : ""}`, [taskKey]);
  return row ? rowToTask(row) : undefined;
}

export async function loadTaskByRef(ctx: OnlineCtx, client: PgClientLike, taskRef: string, forUpdate = false): Promise<TaskRow | undefined> {
  const row = await one(client, `SELECT * FROM ${ctx.tables.tasks} WHERE task_ref = $1${forUpdate ? " FOR UPDATE" : ""}`, [taskRef]);
  return row ? rowToTask(row) : undefined;
}

export async function loadReceipt(ctx: OnlineCtx, client: PgClientLike, receiptId: string, forUpdate = false): Promise<Record<string, unknown> | undefined> {
  const lock = forUpdate ? " FOR UPDATE OF r" : "";
  return one(client, `SELECT r.*, t.task_ref FROM ${ctx.tables.receipts} r JOIN ${ctx.tables.tasks} t ON t.task_key = r.task_key WHERE r.receipt_id = $1${lock}`, [receiptId]);
}

export async function journalHas(ctx: OnlineCtx, client: PgClientLike, taskKey: string): Promise<boolean> {
  const row = await one(client, `SELECT seq FROM ${ctx.tables.journal} WHERE task_key = $1 LIMIT 1`, [taskKey]);
  return row !== undefined;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  throw new Error("stored value is not text");
}
