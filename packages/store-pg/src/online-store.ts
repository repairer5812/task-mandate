import { createHash } from "node:crypto";
import { canonicalJson, normalizePublicJwk, type OnlineActor, onlineKeyIds, TaskMandateError } from "@task-mandate/core";
import { digestKey, normalizePrivateJwk } from "@task-mandate/core/internal";
import { admit } from "./online-admit.js";
import { readConsistency, readLeafProof, readReceiptProof, readTaskAudit, readTreeHead } from "./online-audit.js";
import { keyId, loadTaskByRef, nowSec, type OnlineCtx, personLock, prepare, tablesFor, taskLock } from "./online-ctx.js";
import { abortEndedPending, commitReservation, releaseReservation } from "./online-reservations.js";
import { readTask, registerChunk, registerTask, revokeTask } from "./online-tasks.js";
import { advisoryLock, assertPool, checkedSchema, epochMillis, num, one, pref, pruneStoredPeople, text, withReadTx, withTx } from "./sql.js";
import type { AuditKeyRecord, OnlineInspect, PgOnlineStore, PgOnlineStoreOptions, PgPoolLike, PgSeatSeed } from "./types.js";

function auditThumbprint(publicKey: JsonWebKey): string {
  const pub = normalizePublicJwk(publicKey);
  return createHash("sha256")
    .update(canonicalJson({ crv: pub.crv, kty: pub.kty, x: pub.x }))
    .digest("base64url");
}

function seatSeeds(seats: PgOnlineStoreOptions["seats"]): PgSeatSeed[] {
  if (!seats) return [];
  if (Array.isArray(seats)) return seats.map((seat) => ({ facility: seat.facility, slot: seat.slot, capacity: seat.capacity }));
  const list: PgSeatSeed[] = [];
  for (const [facility, slots] of Object.entries(seats)) {
    for (const [slot, capacity] of Object.entries(slots)) list.push({ facility, slot, capacity: num(capacity) });
  }
  return list;
}

const DEFAULT_MAX_NONCES = 50_000;
const DEFAULT_MAX_NONCES_PER_TASK = 1_024;

function resolveNonceCaps(maxNonces: number | undefined, perTask: number | undefined): { maxNonces: number; maxNoncesPerTask: number } {
  const site = maxNonces ?? DEFAULT_MAX_NONCES;
  if (!Number.isSafeInteger(site) || site < 1) throw new TaskMandateError("CONFIG_INVALID", "maxNonces must be a positive integer");
  if (perTask === undefined) {
    const value = Math.min(DEFAULT_MAX_NONCES_PER_TASK, site - 1);
    if (!Number.isSafeInteger(value) || value < 1) throw new TaskMandateError("CONFIG_INVALID", "maxNoncesPerTask must be a positive integer below maxNonces");
    return { maxNonces: site, maxNoncesPerTask: value };
  }
  if (!Number.isSafeInteger(perTask) || perTask < 1 || perTask >= site) throw new TaskMandateError("CONFIG_INVALID", "maxNoncesPerTask must be a positive integer below maxNonces");
  return { maxNonces: site, maxNoncesPerTask: perTask };
}

/** Pilot store on PostgreSQL. `auditPrivateKey` is checked before any query. */
export function createPgOnlineStore(pool: PgPoolLike, options?: PgOnlineStoreOptions): PgOnlineStore {
  assertPool(pool);
  const privateKey = options?.auditPrivateKey;
  if (!privateKey || typeof privateKey !== "object") throw new TaskMandateError("CONFIG_INVALID", "auditPrivateKey is required");
  const auditPrivateKey = normalizePrivateJwk(privateKey);
  const auditPublicKey = normalizePublicJwk(auditPrivateKey);
  const auditKeyId = auditThumbprint(auditPublicKey);
  const schema = checkedSchema(options?.schema);
  const caps = resolveNonceCaps(options?.maxNonces, options?.maxNoncesPerTask);
  const ctx: OnlineCtx = {
    pool,
    schema,
    prefix: options?.keyPrefix ?? "",
    origin: options?.origin ?? "",
    authorityId: options?.authorityId ?? "",
    clockSkewSec: options?.clockSkewSec ?? 30,
    auditPrivateKey,
    auditPublicKey,
    auditKeyId,
    seats: seatSeeds(options?.seats),
    millis: () => epochMillis(options?.now),
    tables: tablesFor(schema),
    maxNonces: caps.maxNonces,
    maxNoncesPerTask: caps.maxNoncesPerTask,
  };
  const run = <T>(op: () => Promise<T>): Promise<T> => prepare(ctx).then(op);

  return {
    auditKeyId,
    auditPublicKey,
    registerTask: (input) => run(() => registerTask(ctx, input)),
    registerChunk: (input) => run(() => registerChunk(ctx, input)),
    admit: (input) => run(() => admit(ctx, input)),
    revokeTask: (input) => run(() => revokeTask(ctx, input)),
    readTask: (input) => run(() => readTask(ctx, input)),
    commitReservation: (input) => run(() => commitReservation(ctx, input)),
    releaseReservation: (input) => run(() => releaseReservation(ctx, input)),
    setKeyActive: (id, active) => run(() => setKeyActive(ctx, id, active)),
    setWritesOpen: (open) => run(() => setFlag(ctx, "writes_open", open)),
    setOutage: (on) => run(() => setFlag(ctx, "outage", on)),
    seedSeats: (facility, slot, capacity) => run(() => seedSeats(ctx, facility, slot, capacity)),
    seatRemaining: (facility, slot) => run(() => seatRemaining(ctx, facility, slot)),
    personState: (personKey) => run(() => personState(ctx, personKey)),
    inspect: (taskRef) => run(() => inspect(ctx, taskRef)),
    readTreeHead: (meta) => run(() => readTreeHead(ctx, meta)),
    readTaskAudit: (taskRef, meta) => run(() => readTaskAudit(ctx, taskRef, meta)),
    readReceiptProof: (receiptId, status) => run(() => readReceiptProof(ctx, receiptId, status)),
    readLeafProof: (actor: OnlineActor, leafIndex: number) => run(() => readLeafProof(ctx, actor, leafIndex)),
    readConsistency: (fromSize, toSize, meta) => run(() => readConsistency(ctx, fromSize, toSize, meta)),
    listAuditPublicKeys: () => run(() => listAuditKeys(ctx)),
    cleanup: (at, skewSec) => run(() => cleanup(ctx, at, skewSec)),
  };
}

async function setFlag(ctx: OnlineCtx, column: "writes_open" | "outage", value: boolean): Promise<void> {
  await ctx.pool.query(`UPDATE ${ctx.tables.meta} SET ${column} = $1 WHERE id = 1`, [value]);
}

function taskUsesKey(row: Record<string, unknown>, id: string): boolean {
  const ids = onlineKeyIds({ principalThumb: text(row.principal_thumb), agentKeyId: text(row.agent_key_id), ownerIss: text(row.owner_iss), ownerSub: text(row.owner_sub) });
  return ids.principal === id || ids.agent === id || ids.binding === id;
}

/** Update a key only when some stored task uses it. Issuer equality stays on the SQLite HTTP route. */
async function setKeyActive(ctx: OnlineCtx, id: string, active: boolean): Promise<void> {
  await withTx(ctx.pool, async (client) => {
    const listed = await client.query(`SELECT task_key, principal_thumb, agent_key_id, owner_iss, owner_sub FROM ${ctx.tables.tasks} ORDER BY task_key`);
    const matches = listed.rows.filter((row) => taskUsesKey(row, id));
    if (matches.length === 0) return;
    for (const row of matches) await advisoryLock(client, taskLock(ctx, text(row.task_key)));
    await client.query(`INSERT INTO ${ctx.tables.keys} (key_id, active) VALUES ($1, $2) ON CONFLICT (key_id) DO UPDATE SET active = EXCLUDED.active`, [keyId(ctx, id), active]);
  });
}

async function seedSeats(ctx: OnlineCtx, facility: string, slot: string, capacity: number): Promise<void> {
  await ctx.pool.query(
    `INSERT INTO ${ctx.tables.seats} (facility, slot, remaining, capacity) VALUES ($1, $2, $3, $3)
     ON CONFLICT (facility, slot) DO UPDATE SET remaining = EXCLUDED.remaining, capacity = EXCLUDED.capacity`,
    [facility, slot, capacity],
  );
}

async function seatRemaining(ctx: OnlineCtx, facility: string, slot: string): Promise<number | undefined> {
  const row = await one(ctx.pool, `SELECT remaining FROM ${ctx.tables.seats} WHERE facility = $1 AND slot = $2`, [facility, slot]);
  return row ? num(row.remaining) : undefined;
}

async function personState(ctx: OnlineCtx, personKey: string): Promise<string | undefined> {
  const stored = pref(ctx.prefix, await digestKey(personKey));
  const row = await one(ctx.pool, `SELECT state FROM ${ctx.tables.people} WHERE person_key = $1`, [stored]);
  return row ? text(row.state) : undefined;
}

async function inspect(ctx: OnlineCtx, taskRef: string): Promise<OnlineInspect | undefined> {
  return withReadTx(ctx.pool, async (client) => {
    const task = await loadTaskByRef(ctx, client, taskRef);
    if (!task) return undefined;
    const budget = await one(client, `SELECT pending, confirmed FROM ${ctx.tables.budget} WHERE task_key = $1`, [task.taskKey]);
    return { pending: budget ? num(budget.pending) : 0, confirmed: budget ? num(budget.confirmed) : 0, generation: task.generation, status: task.status };
  });
}

async function cleanup(ctx: OnlineCtx, at?: number, skewSec?: number): Promise<void> {
  const sec = at ?? nowSec(ctx);
  const skew = skewSec ?? ctx.clockSkewSec;
  await ctx.pool.query(`DELETE FROM ${ctx.tables.nonces} WHERE expires_at <= $1`, [sec]);
  await ctx.pool.query(`DELETE FROM ${ctx.tables.chunks} WHERE exp + $1 <= $2`, [skew, sec]);
  await pruneStoredPeople(ctx.pool, ctx.tables.people, (personKey) => personLock(ctx, personKey), sec);
  await abortEndedPending(ctx, sec, skew);
}

async function listAuditKeys(ctx: OnlineCtx): Promise<AuditKeyRecord[]> {
  const result = await ctx.pool.query(`SELECT key_id, public_key_json, active, created_at, retired_at_tree_size FROM ${ctx.tables.auditKeys} ORDER BY created_at ASC, key_id ASC`);
  return result.rows.map((row) => {
    const record: AuditKeyRecord = { keyId: text(row.key_id), publicKey: JSON.parse(text(row.public_key_json)) as JsonWebKey, active: row.active === true, createdAt: num(row.created_at) };
    if (row.retired_at_tree_size !== null && row.retired_at_tree_size !== undefined) record.retiredAtTreeSize = num(row.retired_at_tree_size);
    return record;
  });
}
