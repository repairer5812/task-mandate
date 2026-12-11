import { type AdmitInput, type OnlineReceipt, type OnlineResult, onlineFail, sameBound } from "@task-mandate/core";
import { applyPersonClaim, type PersonState } from "@task-mandate/core/internal";
import { keysActive } from "./access.js";
import { journalRevoked, loadTaskByKey, nowSec, num, one, type PilotCtx, personKeyOf, rowToReceipt, taskKeyOf, text, tx, writesAvailable } from "./db.js";

function personState(raw: string | undefined): PersonState | undefined {
  if (raw === undefined) return undefined;
  return JSON.parse(raw) as PersonState;
}

function savePerson(ctx: PilotCtx, key: string, state: PersonState): void {
  ctx.db.prepare("INSERT INTO online_people (person_key, state) VALUES (?, ?) ON CONFLICT(person_key) DO UPDATE SET state = excluded.state").run(key, JSON.stringify(state));
}

function receiptStatus(status: OnlineReceipt["status"]): number {
  return status === "pending" ? 202 : 200;
}

const NONCE_PRUNE_BATCH = 1024;

function pruneExpiredNonces(ctx: PilotCtx, now: number): void {
  ctx.db.prepare("DELETE FROM online_nonces WHERE rowid IN (SELECT rowid FROM online_nonces WHERE expires_at <= ? LIMIT ?)").run(now, NONCE_PRUNE_BATCH);
}

/** Refuse a new live nonce when the table or the live set is already at the cap. Reusing an expired row does not grow the table. */
function nonceTableFull(ctx: PilotCtx, now: number, reusesRow: boolean): boolean {
  const totalRow = one(ctx.db, "SELECT COUNT(*) AS n FROM online_nonces");
  const liveRow = one(ctx.db, "SELECT COUNT(*) AS n FROM online_nonces WHERE expires_at > ?", now);
  const total = totalRow ? num(totalRow.n) : 0;
  const live = liveRow ? num(liveRow.n) : 0;
  if (live >= ctx.maxNonces) return true;
  return !reusesRow && total >= ctx.maxNonces;
}

export function admit(ctx: PilotCtx, input: AdmitInput): OnlineResult<OnlineReceipt> {
  return tx(ctx.db, () => {
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    const key = taskKeyOf(input.bound);
    const task = loadTaskByKey(ctx.db, key);
    if (!task) return onlineFail(journalRevoked(ctx.db, key) ? "TASK_REVOKED" : "TASK_INACTIVE");
    if (task.status === "revoked") return onlineFail("TASK_REVOKED");
    if (!keysActive(ctx.db, task.bound)) return onlineFail("KEY_INACTIVE");
    if (!sameBound(task.bound, input.bound)) return onlineFail("TASK_NOT_ALLOWED");
    const chunk = one(ctx.db, "SELECT token_hash, nbf, exp FROM online_chunks WHERE task_key = ? AND jti = ?", key, input.jti);
    if (!chunk || text(chunk.token_hash) !== input.tokenHash) return onlineFail("CHUNK_UNREGISTERED");
    const now = nowSec(ctx);
    const skew = input.clockSkewSec;
    if (now < num(chunk.nbf) - skew) return onlineFail("NOT_YET_VALID");
    if (now >= num(chunk.exp) + skew || now >= task.bound.tend + skew) return onlineFail("EXPIRED");

    pruneExpiredNonces(ctx, now);
    const nonceRow = one(ctx.db, "SELECT expires_at FROM online_nonces WHERE nonce = ?", input.nonce);
    if (nonceRow && num(nonceRow.expires_at) > now) return onlineFail("REPLAY");
    const taskLive = one(ctx.db, "SELECT COUNT(*) AS n FROM online_nonces WHERE task_key = ? AND expires_at > ?", key, now);
    if ((taskLive ? num(taskLive.n) : 0) >= ctx.maxNoncesPerTask) return onlineFail("LIMIT_EXCEEDED");
    if (nonceTableFull(ctx, now, nonceRow !== undefined)) return onlineFail("STATUS_UNAVAILABLE");
    ctx.db.prepare("INSERT INTO online_nonces (nonce, expires_at, task_key) VALUES (?, ?, ?) ON CONFLICT(nonce) DO UPDATE SET expires_at = excluded.expires_at, task_key = excluded.task_key").run(input.nonce, now + Math.max(input.nonceTtlSec, 1), key);

    const existing = one(ctx.db, "SELECT * FROM online_receipts WHERE task_key = ? AND operation_id = ?", key, input.operationId);
    if (existing) {
      if (text(existing.content_hash) !== input.contentHash) return onlineFail("IDEMPOTENCY_CONFLICT");
      const receipt = rowToReceipt(existing, task.taskRef);
      return { ok: true as const, httpStatus: receiptStatus(receipt.status), value: receipt };
    }

    const attempts = one(ctx.db, "SELECT COUNT(*) AS n FROM online_receipts WHERE task_key = ?", key);
    if ((attempts ? num(attempts.n) : 0) >= task.bound.maxActions * 8) return onlineFail("LIMIT_EXCEEDED");

    const budget = one(ctx.db, "SELECT pending, confirmed FROM online_budget WHERE task_key = ?", key);
    const pending = budget ? num(budget.pending) : 0;
    const confirmed = budget ? num(budget.confirmed) : 0;
    if (pending + confirmed >= task.bound.maxActions) return onlineFail("LIMIT_EXCEEDED");

    if (input.onePerPerson) {
      if (!input.personKey) return onlineFail("PERSON_REQUIRED");
      const personKey = personKeyOf(input.personKey);
      const row = one(ctx.db, "SELECT state FROM online_people WHERE person_key = ?", personKey);
      const current = personState(row ? text(row.state) : undefined);
      const applied = applyPersonClaim(current, { taskKey: input.taskSlotKey, agentKeyId: input.bound.agentKeyId, taskBegin: input.bound.tbeg, expiresAt: input.bound.tend + skew, now, minSwitchSec: input.minSwitchSec });
      if (applied.result === "superseded") {
        savePerson(ctx, personKey, applied.state);
        return onlineFail("SUPERSEDED");
      }
      savePerson(ctx, personKey, applied.state);
    }

    const receiptId = crypto.randomUUID();
    ctx.db.prepare("UPDATE online_budget SET pending = pending + 1 WHERE task_key = ?").run(key);
    ctx.db
      .prepare("INSERT INTO online_receipts (task_key, operation_id, receipt_id, content_hash, generation, status, facility, slot, seats, chunk_exp) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)")
      .run(key, input.operationId, receiptId, input.contentHash, task.generation, input.facility, input.slot, input.seats, num(chunk.exp));
    const stored = one(ctx.db, "SELECT * FROM online_receipts WHERE receipt_id = ?", receiptId);
    if (!stored) return onlineFail("STATUS_UNAVAILABLE");
    return { ok: true as const, httpStatus: 202, value: rowToReceipt(stored, task.taskRef) };
  });
}
