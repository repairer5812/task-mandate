import { readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  type AdmitInput,
  type OnlineActor,
  type OnlineReceipt,
  type OnlineResult,
  type OnlineStoreV1,
  type ReadTaskInput,
  type ReceiptInput,
  type RegisterChunkInput,
  type RegisteredTask,
  type RegisterTaskInput,
  type RevokeResult,
  type RevokeTaskInput,
  type SignedReceiptProof,
  type SignedTreeHead,
  TaskMandateError,
  type TaskView,
} from "@task-mandate/core";
import { admit } from "./admit.js";
import { type AuditMeta, type ConsistencyBundle, createAuditSigner, createEphemeralAuditSigner, readConsistency, readLeafProof, readReceiptProof, readTaskAudit, readTreeHead, type TaskAuditBundle } from "./audit.js";
import { listAuditPublicKeys, registerAuditKey } from "./audit-keys.js";
import { loadTaskByRef, many, num, one, openDatabase, type PilotCtx, personKeyOf, rowToReceipt, run, text, tx } from "./db.js";
import { readLegacyPerson } from "./legacy.js";
import { commitReservation, releaseReservation } from "./reservations.js";
import { readTask, registerChunk, registerTask, revokeTask } from "./tasks.js";

export interface JournalEntry {
  seq: number;
  taskKey: string;
  generation: number;
  revokedAt: number;
}

export interface PilotInspect {
  taskRef: string;
  status: "active" | "revoked";
  generation: number;
  pending: number;
  confirmed: number;
  revokedAt: number | null;
  receipts: OnlineReceipt[];
}

export interface PilotStore extends OnlineStoreV1 {
  readonly filename: string;
  readonly auditPublicKey: JsonWebKey;
  readonly auditKeyId: string;
  readonly ephemeralAuditKey: boolean;
  rotateAuditKey(privateKeyJwk: JsonWebKey): void;
  auditPublicKeys(): JsonWebKey[];
  inspect(taskRef: string): PilotInspect | undefined;
  personState(personKey: string): string | undefined;
  seatRemaining(facility: string, slot: string): number | undefined;
  seedSeats(facility: string, slot: string, capacity: number): void;
  setKeyActive(keyId: string, active: boolean): void;
  setOutage(on: boolean): void;
  cleanup(skewSec: number, nowSecOverride?: number, batchLimit?: number): void;
  exportJournal(): JournalEntry[];
  holdWrites(journal: readonly JournalEntry[]): void;
  replayJournal(journal: readonly JournalEntry[]): void;
  snapshot(): Buffer;
  readLegacy(personKey: string): { current?: unknown; displaced?: unknown } | undefined;
  readTaskAudit(taskRef: string, meta?: AuditMeta): OnlineResult<TaskAuditBundle>;
  readReceiptProof(receiptId: string, status: "confirmed" | "aborted"): OnlineResult<SignedReceiptProof>;
  readTreeHead(meta?: AuditMeta): OnlineResult<{ treeHead: SignedTreeHead; publicKey: JsonWebKey }>;
  readConsistency(fromSize: number, toSize?: number, meta?: AuditMeta): OnlineResult<ConsistencyBundle>;
  readLeafProof(actor: OnlineActor, leafIndex: number): OnlineResult<SignedReceiptProof & { publicKey: JsonWebKey }>;
  close(): void;
}

export interface OpenPilotStoreOptions {
  now?: () => Date;
  clockSkewSec?: number;
  auditKey?: JsonWebKey;
  allowEphemeralAuditKey?: boolean;
  origin?: string;
  authorityId?: string;
  maxNonces?: number;
}

const DEFAULT_MAX_NONCES = 50_000;
const DEFAULT_CLEANUP_BATCH = 1024;

function positiveInteger(value: number, message: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new TaskMandateError("CONFIG_INVALID", message);
}

function openAudit(options?: OpenPilotStoreOptions): { audit: ReturnType<typeof createAuditSigner>; ephemeral: boolean } {
  if (options?.auditKey !== undefined) return { audit: createAuditSigner(options.auditKey), ephemeral: false };
  if (options?.allowEphemeralAuditKey === true) return { audit: createEphemeralAuditSigner(), ephemeral: true };
  throw new TaskMandateError("CONFIG_INVALID", "audit private key is required");
}

export function openPilotStore(filename: string, options?: OpenPilotStoreOptions): PilotStore {
  const maxNonces = options?.maxNonces ?? DEFAULT_MAX_NONCES;
  positiveInteger(maxNonces, "maxNonces must be a positive integer");
  const opened = openAudit(options);
  const ctx: PilotCtx = { db: openDatabase(filename), now: options?.now ?? (() => new Date()), filename, clockSkewSec: options?.clockSkewSec ?? 30, audit: opened.audit, origin: options?.origin, authorityId: options?.authorityId, maxNonces };
  registerAuditKey(ctx, opened.audit);
  const api: PilotStore = {
    filename,
    get auditPublicKey() {
      return ctx.audit.publicKey;
    },
    get auditKeyId() {
      return ctx.audit.keyId;
    },
    ephemeralAuditKey: opened.ephemeral,
    rotateAuditKey(privateKeyJwk) {
      const next = createAuditSigner(privateKeyJwk);
      registerAuditKey(ctx, next);
      ctx.audit = next;
    },
    auditPublicKeys() {
      return listAuditPublicKeys(ctx);
    },
    registerTask: (input: RegisterTaskInput) => Promise.resolve(registerTask(ctx, input)),
    registerChunk: (input: RegisterChunkInput) => Promise.resolve(registerChunk(ctx, input)),
    admit: (input: AdmitInput) => Promise.resolve(admit(ctx, input)),
    revokeTask: (input: RevokeTaskInput) => Promise.resolve(revokeTask(ctx, input)),
    readTask: (input: ReadTaskInput) => Promise.resolve(readTask(ctx, input)),
    commitReservation: (input: ReceiptInput) => Promise.resolve(commitReservation(ctx, input)),
    releaseReservation: (input: ReceiptInput) => Promise.resolve(releaseReservation(ctx, input)),
    inspect: (taskRef) => inspect(ctx, taskRef),
    personState: (personKey) => {
      const row = one(ctx.db, "SELECT state FROM online_people WHERE person_key = ?", personKeyOf(personKey));
      return row ? text(row.state) : undefined;
    },
    seatRemaining: (facility, slot) => {
      const row = one(ctx.db, "SELECT remaining FROM online_seats WHERE facility = ? AND slot = ?", facility, slot);
      return row ? num(row.remaining) : undefined;
    },
    seedSeats: (facility, slot, capacity) => {
      ctx.db.prepare("INSERT INTO online_seats (facility, slot, remaining, capacity) VALUES (?, ?, ?, ?) ON CONFLICT(facility, slot) DO UPDATE SET remaining = excluded.remaining, capacity = excluded.capacity").run(facility, slot, capacity, capacity);
    },
    setKeyActive: (keyId, active) => {
      ctx.db.prepare("INSERT INTO online_keys (key_id, active) VALUES (?, ?) ON CONFLICT(key_id) DO UPDATE SET active = excluded.active").run(keyId, active ? 1 : 0);
    },
    setOutage: (on) => {
      run(ctx.db, "UPDATE online_meta SET outage = ? WHERE id = 1", on ? 1 : 0);
    },
    cleanup: (skewSec, nowSecOverride, batchLimit) => {
      const batch = batchLimit ?? DEFAULT_CLEANUP_BATCH;
      positiveInteger(batch, "cleanup batch must be a positive integer");
      const now = nowSecOverride ?? Math.floor(ctx.now().getTime() / 1000);
      if (!Number.isSafeInteger(now)) throw new TaskMandateError("CONFIG_INVALID", "cleanup time is invalid");
      ctx.db.prepare("DELETE FROM online_nonces WHERE rowid IN (SELECT rowid FROM online_nonces WHERE expires_at <= ? LIMIT ?)").run(now, batch);
      ctx.db.prepare("DELETE FROM online_chunks WHERE rowid IN (SELECT rowid FROM online_chunks WHERE exp + ? <= ? LIMIT ?)").run(skewSec, now, batch);
    },
    exportJournal: () => many(ctx.db, "SELECT seq, task_key, generation, revoked_at FROM online_journal ORDER BY seq").map(journalRow),
    holdWrites: (journal) => holdWrites(ctx, journal),
    replayJournal: (journal) => replayJournal(ctx, journal),
    snapshot: () => {
      ctx.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      return readFileSync(filename);
    },
    readLegacy: (personKey) => readLegacyPerson(ctx.db, personKey),
    readTaskAudit: (taskRef, meta) => readTaskAudit(ctx, taskRef, meta),
    readReceiptProof: (receiptId, status) => readReceiptProof(ctx, receiptId, status),
    readTreeHead: (meta) => readTreeHead(ctx, meta),
    readConsistency: (fromSize, toSize, meta) => readConsistency(ctx, fromSize, toSize, meta),
    readLeafProof: (actor, leafIndex) => readLeafProof(ctx, actor, leafIndex),
    close: () => ctx.db.close(),
  };
  return api;
}

function journalRow(row: Record<string, unknown>): JournalEntry {
  return { seq: num(row.seq), taskKey: text(row.task_key), generation: num(row.generation), revokedAt: num(row.revoked_at) };
}

function inspect(ctx: PilotCtx, taskRef: string): PilotInspect | undefined {
  const task = loadTaskByRef(ctx.db, taskRef);
  if (!task) return undefined;
  const budget = one(ctx.db, "SELECT pending, confirmed FROM online_budget WHERE task_key = ?", task.taskKey);
  const receipts = many(ctx.db, "SELECT * FROM online_receipts WHERE task_key = ?", task.taskKey).map((row) => rowToReceipt(row, task.taskRef));
  return { taskRef, status: task.status, generation: task.generation, pending: budget ? num(budget.pending) : 0, confirmed: budget ? num(budget.confirmed) : 0, revokedAt: task.revokedAt, receipts };
}

function holdWrites(ctx: PilotCtx, journal: readonly JournalEntry[]): void {
  tx(ctx.db, () => {
    const applied = one(ctx.db, "SELECT applied_seq FROM online_meta WHERE id = 1");
    const current = applied ? num(applied.applied_seq) : 0;
    if (journal.some((entry) => entry.seq > current)) run(ctx.db, "UPDATE online_meta SET writes_open = 0 WHERE id = 1");
  });
}

function replayJournal(ctx: PilotCtx, journal: readonly JournalEntry[]): void {
  tx(ctx.db, () => {
    for (const entry of [...journal].sort((left, right) => left.seq - right.seq)) {
      const task = one(ctx.db, "SELECT status FROM online_tasks WHERE task_key = ?", entry.taskKey);
      if (task && text(task.status) !== "revoked") {
        run(ctx.db, "UPDATE online_tasks SET status = 'revoked', generation = ?, revoked_at = ? WHERE task_key = ? AND status = 'active'", entry.generation, entry.revokedAt, entry.taskKey);
      }
      ctx.db.prepare("INSERT INTO online_journal (seq, task_key, generation, revoked_at) VALUES (?, ?, ?, ?) ON CONFLICT(seq) DO NOTHING").run(entry.seq, entry.taskKey, entry.generation, entry.revokedAt);
    }
    const max = journal.reduce((highest, entry) => Math.max(highest, entry.seq), 0);
    const applied = one(ctx.db, "SELECT applied_seq FROM online_meta WHERE id = 1");
    const current = applied ? num(applied.applied_seq) : 0;
    run(ctx.db, "UPDATE online_meta SET applied_seq = ?, writes_open = 1 WHERE id = 1", Math.max(current, max));
  });
}

export function restorePilotFile(filename: string, bytes: Buffer): void {
  rmSync(`${filename}-wal`, { force: true });
  rmSync(`${filename}-shm`, { force: true });
  writeFileSync(filename, bytes);
}

export type { OnlineResult, RegisteredTask, RevokeResult, TaskView };
