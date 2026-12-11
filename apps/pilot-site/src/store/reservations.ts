import { type OnlineReceipt, type OnlineResult, onlineFail, type ReceiptInput } from "@task-mandate/core";
import { keysActive } from "./access.js";
import { appendAuditEntry } from "./audit.js";
import { loadTaskByKey, many, nowSec, num, one, type PilotCtx, rowToReceipt, run, type TaskRow, text, tx, writesAvailable } from "./db.js";

function loadReceipt(ctx: PilotCtx, receiptId: string): { row: Record<string, unknown>; taskRef: string } | undefined {
  const row = one(ctx.db, "SELECT r.*, t.task_ref FROM online_receipts r JOIN online_tasks t ON t.task_key = r.task_key WHERE r.receipt_id = ?", receiptId);
  if (!row) return undefined;
  return { row, taskRef: text(row.task_ref) };
}

function finish(receipt: OnlineReceipt): OnlineResult<OnlineReceipt> {
  return { ok: true, httpStatus: receipt.status === "pending" ? 202 : 200, value: receipt };
}

/** Move a pending receipt to aborted, release its budget once, and log an audit leaf. */
function abortPending(ctx: PilotCtx, receipt: OnlineReceipt, taskKey: string, task: TaskRow | undefined, at: number): boolean {
  const changed = run(ctx.db, "UPDATE online_receipts SET status = 'aborted' WHERE receipt_id = ? AND status = 'pending'", receipt.receiptId);
  if (changed !== 1) return false;
  run(ctx.db, "UPDATE online_budget SET pending = pending - 1 WHERE task_key = ? AND pending > 0", taskKey);
  appendAuditEntry(ctx, {
    taskRef: receipt.taskRef,
    event: "reservation.aborted",
    origin: task?.bound.aud ?? ctx.origin ?? "",
    authorityId: task?.bound.authorityId ?? ctx.authorityId ?? "",
    generation: receipt.generation,
    at,
    receiptId: receipt.receiptId,
    operationId: receipt.operationId,
    status: "aborted",
    contentHash: receipt.contentHash,
    facility: receipt.facility,
    slot: receipt.slot,
    seats: receipt.seats,
  });
  return true;
}

export function commitReservation(ctx: PilotCtx, input: ReceiptInput): OnlineResult<OnlineReceipt> {
  return tx(ctx.db, () => {
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    const loaded = loadReceipt(ctx, input.receiptId);
    if (!loaded) return onlineFail("NOT_FOUND");
    const current = rowToReceipt(loaded.row, loaded.taskRef);
    if (current.status !== "pending") return finish(current);
    const taskKey = text(loaded.row.task_key);
    const task = loadTaskByKey(ctx.db, taskKey);
    const now = nowSec(ctx);
    const skew = ctx.clockSkewSec;
    const pastEnd = task !== undefined && (now >= task.bound.tend + skew || now >= num(loaded.row.chunk_exp) + skew);
    const notCurrent = task !== undefined && (task.status !== "active" || task.generation !== current.generation || !keysActive(ctx.db, task.bound));
    if (task === undefined || pastEnd || notCurrent) {
      abortPending(ctx, current, taskKey, task, now);
      const after = loadReceipt(ctx, current.receiptId);
      if (!after) return onlineFail("STATUS_UNAVAILABLE");
      return finish(rowToReceipt(after.row, after.taskRef));
    }
    const taken = run(ctx.db, "UPDATE online_seats SET remaining = remaining - ? WHERE facility = ? AND slot = ? AND remaining >= ?", current.seats, current.facility, current.slot, current.seats);
    if (taken !== 1) {
      abortPending(ctx, current, taskKey, task, now);
      const after = loadReceipt(ctx, current.receiptId);
      if (!after) return onlineFail("STATUS_UNAVAILABLE");
      return finish(rowToReceipt(after.row, after.taskRef));
    }
    const confirmed = run(ctx.db, "UPDATE online_receipts SET status = 'confirmed' WHERE receipt_id = ? AND status = 'pending'", current.receiptId);
    if (confirmed !== 1) throw new Error("receipt confirm lost the pending row");
    run(ctx.db, "UPDATE online_budget SET pending = pending - 1, confirmed = confirmed + 1 WHERE task_key = ? AND pending > 0", taskKey);
    appendAuditEntry(ctx, {
      taskRef: current.taskRef,
      event: "reservation.confirmed",
      origin: task.bound.aud,
      authorityId: task.bound.authorityId,
      generation: task.generation,
      at: now,
      receiptId: current.receiptId,
      operationId: current.operationId,
      status: "confirmed",
      contentHash: current.contentHash,
      facility: current.facility,
      slot: current.slot,
      seats: current.seats,
    });
    const after = loadReceipt(ctx, current.receiptId);
    if (!after) return onlineFail("STATUS_UNAVAILABLE");
    return finish(rowToReceipt(after.row, after.taskRef));
  });
}

/** Abort pending receipts whose task window has ended. A chunk that expired on its own is left pending. */
export function abortEndedPending(ctx: PilotCtx, now: number, skew: number, batch: number): void {
  const due = many(ctx.db, "SELECT r.receipt_id FROM online_receipts r JOIN online_tasks t ON t.task_key = r.task_key WHERE r.status = 'pending' AND t.tend + ? <= ? ORDER BY r.receipt_id LIMIT ?", skew, now, batch);
  for (const item of due) {
    const receiptId = text(item.receipt_id);
    tx(ctx.db, () => {
      const loaded = loadReceipt(ctx, receiptId);
      if (!loaded || text(loaded.row.status) !== "pending") return;
      const taskKey = text(loaded.row.task_key);
      const task = loadTaskByKey(ctx.db, taskKey);
      if (!task || now < task.bound.tend + skew) return;
      abortPending(ctx, rowToReceipt(loaded.row, loaded.taskRef), taskKey, task, now);
    });
  }
}

export function releaseReservation(ctx: PilotCtx, input: ReceiptInput): OnlineResult<OnlineReceipt> {
  return tx(ctx.db, () => {
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    const loaded = loadReceipt(ctx, input.receiptId);
    if (!loaded) return onlineFail("NOT_FOUND");
    const current = rowToReceipt(loaded.row, loaded.taskRef);
    if (current.status === "pending") {
      const taskKey = text(loaded.row.task_key);
      abortPending(ctx, current, taskKey, loadTaskByKey(ctx.db, taskKey), nowSec(ctx));
    }
    const after = loadReceipt(ctx, current.receiptId);
    if (!after) return onlineFail("STATUS_UNAVAILABLE");
    return finish(rowToReceipt(after.row, after.taskRef));
  });
}
