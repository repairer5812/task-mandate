import { type OnlineReceipt, type OnlineResult, onlineFail, type ReceiptInput } from "@task-mandate/core";
import { keysActive } from "./online-access.js";
import { appendAuditEntry } from "./online-audit.js";
import { loadReceipt, loadTaskByKey, nowSec, type OnlineCtx, rowToReceipt, seatLock, type TaskRow, taskLock, writesOpen } from "./online-ctx.js";
import { advisoryLock, num, text, withTx } from "./sql.js";
import type { PgClientLike } from "./types.js";

function finish(receipt: OnlineReceipt): OnlineResult<OnlineReceipt> {
  return { ok: true, httpStatus: receipt.status === "pending" ? 202 : 200, value: receipt };
}

async function abortPending(ctx: OnlineCtx, client: PgClientLike, receipt: OnlineReceipt, taskKey: string, task: TaskRow | undefined, at: number): Promise<boolean> {
  const changed = await client.query(`UPDATE ${ctx.tables.receipts} SET status = 'aborted' WHERE receipt_id = $1 AND status = 'pending' RETURNING receipt_id`, [receipt.receiptId]);
  if (changed.rows.length !== 1) return false;
  await client.query(`UPDATE ${ctx.tables.budget} SET pending = pending - 1 WHERE task_key = $1 AND pending > 0`, [taskKey]);
  await appendAuditEntry(ctx, client, {
    taskRef: receipt.taskRef,
    event: "reservation.aborted",
    origin: task?.bound.aud ?? ctx.origin,
    authorityId: task?.bound.authorityId ?? ctx.authorityId,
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

async function reload(ctx: OnlineCtx, client: PgClientLike, receiptId: string): Promise<OnlineReceipt | undefined> {
  const row = await loadReceipt(ctx, client, receiptId);
  return row ? rowToReceipt(row, text(row.task_ref)) : undefined;
}

export function commitReservation(ctx: OnlineCtx, input: ReceiptInput): Promise<OnlineResult<OnlineReceipt>> {
  return withTx(ctx.pool, async (client) => {
    if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
    const located = await loadReceipt(ctx, client, input.receiptId);
    if (!located) return onlineFail("NOT_FOUND");
    const taskKey = text(located.task_key);
    await advisoryLock(client, taskLock(ctx, taskKey));
    const loaded = await loadReceipt(ctx, client, input.receiptId, true);
    if (!loaded) return onlineFail("NOT_FOUND");
    const current = rowToReceipt(loaded, text(loaded.task_ref));
    if (current.status !== "pending") return finish(current);
    const task = await loadTaskByKey(ctx, client, taskKey, true);
    const now = nowSec(ctx);
    const skew = ctx.clockSkewSec;
    const pastEnd = task !== undefined && (now >= task.bound.tend + skew || now >= num(loaded.chunk_exp) + skew);
    const notCurrent = task !== undefined && (task.status !== "active" || task.generation !== current.generation || !(await keysActive(ctx, client, task.bound)));
    if (task === undefined || pastEnd || notCurrent) {
      await abortPending(ctx, client, current, taskKey, task, now);
      const after = await reload(ctx, client, current.receiptId);
      return after ? finish(after) : onlineFail("STATUS_UNAVAILABLE");
    }
    await advisoryLock(client, seatLock(ctx, current.facility, current.slot));
    const taken = await client.query(`UPDATE ${ctx.tables.seats} SET remaining = remaining - $1 WHERE facility = $2 AND slot = $3 AND remaining >= $1 RETURNING remaining`, [current.seats, current.facility, current.slot]);
    if (taken.rows.length !== 1) {
      await abortPending(ctx, client, current, taskKey, task, now);
      const after = await reload(ctx, client, current.receiptId);
      return after ? finish(after) : onlineFail("STATUS_UNAVAILABLE");
    }
    const confirmed = await client.query(`UPDATE ${ctx.tables.receipts} SET status = 'confirmed' WHERE receipt_id = $1 AND status = 'pending' RETURNING receipt_id`, [current.receiptId]);
    if (confirmed.rows.length !== 1) throw new Error("receipt confirm lost the pending row");
    await client.query(`UPDATE ${ctx.tables.budget} SET pending = pending - 1, confirmed = confirmed + 1 WHERE task_key = $1 AND pending > 0`, [taskKey]);
    await appendAuditEntry(ctx, client, {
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
    const after = await reload(ctx, client, current.receiptId);
    return after ? finish(after) : onlineFail("STATUS_UNAVAILABLE");
  });
}

export function releaseReservation(ctx: OnlineCtx, input: ReceiptInput): Promise<OnlineResult<OnlineReceipt>> {
  return withTx(ctx.pool, async (client) => {
    if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
    const located = await loadReceipt(ctx, client, input.receiptId);
    if (!located) return onlineFail("NOT_FOUND");
    const taskKey = text(located.task_key);
    await advisoryLock(client, taskLock(ctx, taskKey));
    const loaded = await loadReceipt(ctx, client, input.receiptId, true);
    if (!loaded) return onlineFail("NOT_FOUND");
    const current = rowToReceipt(loaded, text(loaded.task_ref));
    if (current.status === "pending") await abortPending(ctx, client, current, taskKey, await loadTaskByKey(ctx, client, taskKey), nowSec(ctx));
    const after = await reload(ctx, client, current.receiptId);
    return after ? finish(after) : onlineFail("STATUS_UNAVAILABLE");
  });
}
