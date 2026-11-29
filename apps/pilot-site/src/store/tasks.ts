import { type OnlineResult, onlineFail, type ReadTaskInput, type RegisterChunkInput, type RegisteredTask, type RegisterTaskInput, type RevokeResult, type RevokeTaskInput, sameBound, type TaskView } from "@task-mandate/core";
import { activateNewKeys, createAllowed, manageAllowed } from "./access.js";
import { appendAuditEntry } from "./audit.js";
import { insertTask, journalRevoked, loadTaskByKey, loadTaskByRef, many, nowSec, num, one, type PilotCtx, rowToReceipt, run, taskKeyOf, text, tx, writesAvailable } from "./db.js";

function registered(ctx: PilotCtx, taskRef: string): RegisteredTask {
  const task = loadTaskByRef(ctx.db, taskRef);
  if (!task) throw new Error("task disappeared");
  return { taskRef: task.taskRef, taskKey: task.taskKey, generation: task.generation, status: task.status, bound: task.bound };
}

export function registerTask(ctx: PilotCtx, input: RegisterTaskInput): OnlineResult<RegisteredTask> {
  return tx(ctx.db, () => {
    if (!createAllowed(input.actor, input.bound)) return onlineFail("AUTH_REQUIRED");
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    const key = taskKeyOf(input.bound);
    const existing = loadTaskByKey(ctx.db, key);
    if (!existing && journalRevoked(ctx.db, key)) return onlineFail("TASK_REVOKED");
    if (!activateNewKeys(ctx.db, input.bound)) return onlineFail("KEY_INACTIVE");
    if (existing?.status === "revoked") return onlineFail("TASK_REVOKED");
    if (existing) {
      if (!sameBound(existing.bound, input.bound)) return onlineFail("TASK_NOT_ALLOWED");
      return { ok: true as const, httpStatus: 200, value: { taskRef: existing.taskRef, taskKey: existing.taskKey, generation: existing.generation, status: existing.status, bound: existing.bound } };
    }
    const taskRef = crypto.randomUUID();
    insertTask(ctx.db, { taskKey: key, taskRef, bound: input.bound, status: "active", generation: 1, revokedAt: null });
    appendAuditEntry(ctx, { taskRef, event: "task.registered", origin: input.bound.aud, authorityId: input.bound.authorityId, generation: 1, at: nowSec(ctx) });
    return { ok: true as const, httpStatus: 201, value: registered(ctx, taskRef) };
  });
}

export function registerChunk(ctx: PilotCtx, input: RegisterChunkInput): OnlineResult<{ jti: string; taskRef: string }> {
  return tx(ctx.db, () => {
    const task = loadTaskByRef(ctx.db, input.taskRef);
    const denied = manageAllowed(input.actor, task);
    if (denied) return denied;
    if (!task) return onlineFail("NOT_FOUND");
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    if (task.status === "revoked") return onlineFail("TASK_REVOKED");
    if (!sameBound(task.bound, input.bound)) return onlineFail("TASK_NOT_ALLOWED");
    if (input.nbf > input.exp || input.exp > task.bound.tend || input.nbf < task.bound.tbeg) return onlineFail("TASK_NOT_ALLOWED");
    const row = one(ctx.db, "SELECT token_hash FROM online_chunks WHERE task_key = ? AND jti = ?", task.taskKey, input.jti);
    if (row) {
      if (text(row.token_hash) !== input.tokenHash) return onlineFail("CHUNK_UNREGISTERED");
      return { ok: true as const, httpStatus: 204, value: { jti: input.jti, taskRef: task.taskRef } };
    }
    ctx.db.prepare("INSERT INTO online_chunks (task_key, jti, token_hash, nbf, exp) VALUES (?, ?, ?, ?, ?)").run(task.taskKey, input.jti, input.tokenHash, input.nbf, input.exp);
    return { ok: true as const, httpStatus: 204, value: { jti: input.jti, taskRef: task.taskRef } };
  });
}

export function revokeTask(ctx: PilotCtx, input: RevokeTaskInput): OnlineResult<RevokeResult> {
  return tx(ctx.db, () => {
    const task = loadTaskByRef(ctx.db, input.taskRef);
    const denied = manageAllowed(input.actor, task);
    if (denied || !task) return denied ?? onlineFail("NOT_FOUND");
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    if (task.status === "revoked") {
      return { ok: true as const, httpStatus: 204, value: { taskRef: task.taskRef, generation: task.generation, revokedAt: task.revokedAt ?? nowSec(ctx), status: "revoked" as const } };
    }
    const revokedAt = nowSec(ctx);
    run(ctx.db, "UPDATE online_tasks SET status = 'revoked', generation = generation + 1, revoked_at = ? WHERE task_ref = ? AND status = 'active'", revokedAt, task.taskRef);
    const next = loadTaskByRef(ctx.db, task.taskRef);
    if (!next) return onlineFail("STATUS_UNAVAILABLE");
    if (next.status !== "revoked") return onlineFail("STATUS_UNAVAILABLE");
    ctx.db.prepare("INSERT INTO online_journal (task_key, generation, revoked_at) VALUES (?, ?, ?)").run(next.taskKey, next.generation, revokedAt);
    const seqRow = one(ctx.db, "SELECT MAX(seq) AS seq FROM online_journal");
    run(ctx.db, "UPDATE online_meta SET applied_seq = ? WHERE id = 1", num(seqRow?.seq));
    appendAuditEntry(ctx, { taskRef: next.taskRef, event: "task.revoked", origin: next.bound.aud, authorityId: next.bound.authorityId, generation: next.generation, at: revokedAt });
    return { ok: true as const, httpStatus: 204, value: { taskRef: next.taskRef, generation: next.generation, revokedAt, status: "revoked" as const } };
  });
}

export function readTask(ctx: PilotCtx, input: ReadTaskInput): OnlineResult<TaskView> {
  return tx(ctx.db, () => {
    const task = loadTaskByRef(ctx.db, input.taskRef);
    const denied = manageAllowed(input.actor, task);
    if (denied || !task) return denied ?? onlineFail("NOT_FOUND");
    if (!writesAvailable(ctx.db)) return onlineFail("STATUS_UNAVAILABLE");
    const receipts = many(ctx.db, "SELECT * FROM online_receipts WHERE task_key = ? ORDER BY operation_id", task.taskKey).map((row) => rowToReceipt(row, task.taskRef));
    return { ok: true as const, httpStatus: 200, value: { taskRef: task.taskRef, status: task.status, generation: task.generation, revokedAt: task.revokedAt, bound: task.bound, receipts } };
  });
}
