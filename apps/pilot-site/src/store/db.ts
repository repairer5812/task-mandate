import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { OnlineBound, OnlineReceipt } from "@task-mandate/core";
import { canonicalJson } from "@task-mandate/core";
import type { AuditSigner } from "./audit.js";

export interface PilotCtx {
  db: DatabaseSync;
  now: () => Date;
  filename: string;
  clockSkewSec: number;
  audit: AuditSigner;
  origin?: string;
  authorityId?: string;
  maxNonces: number;
  maxNoncesPerTask: number;
  /** Verified copy of `online_audit_log.leaf_hash` in leaf order. Rebuilt when count or the last hash disagrees. */
  leafHashes?: string[];
}

function ensureColumn(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const exists = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { ok: number } | undefined;
  if (!exists) return;
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((item) => item.name === column)) db.exec(ddl);
}

export function openDatabase(filename: string): DatabaseSync {
  const db = new DatabaseSync(filename, { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  const schema = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../model/schema-v1.sql"), "utf8");
  db.exec(schema);
  ensureColumn(db, "online_audit_log", "receipt_id", "ALTER TABLE online_audit_log ADD COLUMN receipt_id TEXT");
  ensureColumn(db, "online_nonces", "task_key", "ALTER TABLE online_nonces ADD COLUMN task_key TEXT");
  ensureColumn(db, "online_audit_keys", "retired_at_tree_size", "ALTER TABLE online_audit_keys ADD COLUMN retired_at_tree_size INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS idx_online_nonces_task ON online_nonces (task_key, expires_at)");
  return db;
}

export function tx<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = run();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction is already closed.
    }
    throw error;
  }
}

export function num(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  throw new Error("stored value is not a number");
}

export function text(value: unknown): string {
  if (typeof value === "string") return value;
  throw new Error("stored value is not text");
}

type Row = Record<string, unknown>;

export function one(db: DatabaseSync, query: string, ...args: SQLInputValue[]): Row | undefined {
  return db.prepare(query).get(...args) as Row | undefined;
}

export function many(db: DatabaseSync, query: string, ...args: SQLInputValue[]): Row[] {
  return db.prepare(query).all(...args) as Row[];
}

export function run(db: DatabaseSync, query: string, ...args: SQLInputValue[]): number {
  return num(db.prepare(query).run(...args).changes);
}

export function taskKeyOf(bound: Pick<OnlineBound, "authorityId" | "aud" | "iss" | "tid">): string {
  return JSON.stringify([bound.authorityId, bound.aud, bound.iss, bound.tid]);
}

/** SHA-256 hex matching `@task-mandate/core`'s `digestKey`, safe as a SQLite TEXT key on Node 22+. */
export function personKeyOf(personKey: string): string {
  return createHash("sha256").update(personKey, "utf8").digest("hex");
}

export function writesAvailable(db: DatabaseSync): boolean {
  const row = one(db, "SELECT writes_open, outage FROM online_meta WHERE id = 1");
  return !!row && num(row.writes_open) === 1 && num(row.outage) === 0;
}

export interface TaskRow {
  taskKey: string;
  taskRef: string;
  bound: OnlineBound;
  status: "active" | "revoked";
  generation: number;
  revokedAt: number | null;
}

export function rowToTask(row: Row): TaskRow {
  const status = text(row.status);
  if (status !== "active" && status !== "revoked") throw new Error("stored task status is invalid");
  return {
    taskKey: text(row.task_key),
    taskRef: text(row.task_ref),
    status,
    generation: num(row.generation),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : num(row.revoked_at),
    bound: {
      authorityId: text(row.authority_id),
      aud: text(row.aud),
      iss: text(row.iss),
      sub: text(row.sub),
      tid: text(row.tid),
      agentKeyId: text(row.agent_key_id),
      principalThumb: text(row.principal_thumb),
      taskType: text(row.task_type),
      resource: text(row.resource),
      params: JSON.parse(text(row.params_json)) as Record<string, unknown>,
      maxActions: num(row.max_actions),
      tbeg: num(row.tbeg),
      tend: num(row.tend),
      ownerIss: text(row.owner_iss),
      ownerSub: text(row.owner_sub),
      constraints: JSON.parse(text(row.constraints_json)) as string[],
    },
  };
}

export function loadTaskByRef(db: DatabaseSync, taskRef: string): TaskRow | undefined {
  const row = one(db, "SELECT * FROM online_tasks WHERE task_ref = ?", taskRef);
  return row ? rowToTask(row) : undefined;
}

export function loadTaskByKey(db: DatabaseSync, taskKey: string): TaskRow | undefined {
  const row = one(db, "SELECT * FROM online_tasks WHERE task_key = ?", taskKey);
  return row ? rowToTask(row) : undefined;
}

/** The revoke journal is the record that remains after the task row is gone. */
export function journalRevoked(db: DatabaseSync, taskKey: string): boolean {
  return one(db, "SELECT seq FROM online_journal WHERE task_key = ? LIMIT 1", taskKey) !== undefined;
}

export function insertTask(db: DatabaseSync, task: TaskRow): void {
  const bound = task.bound;
  db.prepare(
    `INSERT INTO online_tasks (
      task_key, task_ref, authority_id, aud, iss, sub, tid, owner_iss, owner_sub, principal_thumb, agent_key_id,
      task_type, resource, params_json, constraints_json, tbeg, tend, max_actions, status, generation, revoked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    task.taskKey,
    task.taskRef,
    bound.authorityId,
    bound.aud,
    bound.iss,
    bound.sub,
    bound.tid,
    bound.ownerIss,
    bound.ownerSub,
    bound.principalThumb,
    bound.agentKeyId,
    bound.taskType,
    bound.resource,
    canonicalJson(bound.params),
    JSON.stringify([...bound.constraints].sort()),
    bound.tbeg,
    bound.tend,
    bound.maxActions,
    task.status,
    task.generation,
    task.revokedAt,
  );
  db.prepare("INSERT INTO online_budget (task_key, pending, confirmed) VALUES (?, 0, 0)").run(task.taskKey);
}

export function rowToReceipt(row: Row, taskRef: string): OnlineReceipt {
  const status = text(row.status);
  if (status !== "pending" && status !== "confirmed" && status !== "aborted") throw new Error("stored receipt status is invalid");
  return { receiptId: text(row.receipt_id), taskRef, operationId: text(row.operation_id), generation: num(row.generation), status, contentHash: text(row.content_hash), facility: text(row.facility), slot: text(row.slot), seats: num(row.seats) };
}

export function nowSec(ctx: PilotCtx): number {
  return Math.floor(ctx.now().getTime() / 1000);
}
