import { canonicalJson, type OnlineResult, onlineFail, type ReadTaskInput, type RegisterChunkInput, type RegisteredTask, type RegisterTaskInput, type RevokeResult, type RevokeTaskInput, sameBound, type TaskView } from "@task-mandate/core";
import { activateNewKeys, createAllowed, manageAllowed } from "./online-access.js";
import { appendAuditEntry } from "./online-audit.js";
import { journalHas, loadTaskByKey, loadTaskByRef, nowSec, type OnlineCtx, rowToReceipt, storedTaskKey, type TaskRow, taskLock, writesOpen } from "./online-ctx.js";
import { advisoryLock, num, one, text, withReadTx, withTx } from "./sql.js";
import type { PgClientLike } from "./types.js";

function pass<T>(httpStatus: number, value: T): OnlineResult<T> {
  return { ok: true, httpStatus, value };
}

async function insertTask(ctx: OnlineCtx, client: PgClientLike, task: TaskRow): Promise<void> {
  const bound = task.bound;
  await client.query(
    `INSERT INTO ${ctx.tables.tasks} (
      task_key, task_ref, authority_id, aud, iss, sub, tid, owner_iss, owner_sub, principal_thumb, agent_key_id,
      task_type, resource, params_json, constraints_json, tbeg, tend, max_actions, status, generation, revoked_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)`,
    [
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
      canonicalJson([...bound.constraints].sort()),
      bound.tbeg,
      bound.tend,
      bound.maxActions,
      task.status,
      task.generation,
      task.revokedAt,
    ],
  );
  await client.query(`INSERT INTO ${ctx.tables.budget} (task_key, pending, confirmed) VALUES ($1, 0, 0)`, [task.taskKey]);
}

export function registerTask(ctx: OnlineCtx, input: RegisterTaskInput): Promise<OnlineResult<RegisteredTask>> {
  return withTx(ctx.pool, async (client) => {
    if (!createAllowed(input.actor, input.bound)) return onlineFail("AUTH_REQUIRED");
    if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
    const key = storedTaskKey(ctx, input.bound);
    await advisoryLock(client, taskLock(ctx, key));
    const existing = await loadTaskByKey(ctx, client, key, true);
    if (!existing && (await journalHas(ctx, client, key))) return onlineFail("TASK_REVOKED");
    if (!(await activateNewKeys(ctx, client, input.bound))) return onlineFail("KEY_INACTIVE");
    if (existing?.status === "revoked") return onlineFail("TASK_REVOKED");
    if (existing) {
      if (!sameBound(existing.bound, input.bound)) return onlineFail("TASK_NOT_ALLOWED");
      return pass(200, { taskRef: existing.taskRef, taskKey: existing.taskKey, generation: existing.generation, status: existing.status, bound: existing.bound });
    }
    const taskRef = crypto.randomUUID();
    const task: TaskRow = { taskKey: key, taskRef, bound: input.bound, status: "active", generation: 1, revokedAt: null };
    await insertTask(ctx, client, task);
    await appendAuditEntry(ctx, client, { taskRef, event: "task.registered", origin: input.bound.aud, authorityId: input.bound.authorityId, generation: 1, at: nowSec(ctx) });
    const stored = await loadTaskByRef(ctx, client, taskRef);
    if (!stored) return onlineFail("STATUS_UNAVAILABLE");
    return pass(201, { taskRef: stored.taskRef, taskKey: stored.taskKey, generation: stored.generation, status: stored.status, bound: stored.bound });
  });
}

export function registerChunk(ctx: OnlineCtx, input: RegisterChunkInput): Promise<OnlineResult<{ jti: string; taskRef: string }>> {
  return withTx(ctx.pool, async (client) => {
    const located = await loadTaskByRef(ctx, client, input.taskRef);
    const denied = manageAllowed(input.actor, located);
    if (denied) return denied;
    if (!located) return onlineFail("NOT_FOUND");
    await advisoryLock(client, taskLock(ctx, located.taskKey));
    const task = await loadTaskByRef(ctx, client, input.taskRef, true);
    if (!task) return onlineFail("NOT_FOUND");
    if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
    if (task.status === "revoked") return onlineFail("TASK_REVOKED");
    if (!sameBound(task.bound, input.bound)) return onlineFail("TASK_NOT_ALLOWED");
    if (input.nbf > input.exp || input.exp > task.bound.tend || input.nbf < task.bound.tbeg) return onlineFail("TASK_NOT_ALLOWED");
    const row = await one(client, `SELECT token_hash FROM ${ctx.tables.chunks} WHERE task_key = $1 AND jti = $2`, [task.taskKey, input.jti]);
    if (row) {
      if (text(row.token_hash) !== input.tokenHash) return onlineFail("CHUNK_UNREGISTERED");
      return pass(204, { jti: input.jti, taskRef: task.taskRef });
    }
    await client.query(`INSERT INTO ${ctx.tables.chunks} (task_key, jti, token_hash, nbf, exp) VALUES ($1, $2, $3, $4, $5)`, [task.taskKey, input.jti, input.tokenHash, input.nbf, input.exp]);
    return pass(204, { jti: input.jti, taskRef: task.taskRef });
  });
}

export function revokeTask(ctx: OnlineCtx, input: RevokeTaskInput): Promise<OnlineResult<RevokeResult>> {
  return withTx(ctx.pool, async (client) => {
    const located = await loadTaskByRef(ctx, client, input.taskRef);
    const denied = manageAllowed(input.actor, located);
    if (denied || !located) return denied ?? onlineFail("NOT_FOUND");
    await advisoryLock(client, taskLock(ctx, located.taskKey));
    const task = await loadTaskByRef(ctx, client, input.taskRef, true);
    if (!task) return onlineFail("NOT_FOUND");
    if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
    const revokedAt = nowSec(ctx);
    if (task.status === "revoked") return pass(204, { taskRef: task.taskRef, generation: task.generation, revokedAt: task.revokedAt ?? revokedAt, status: "revoked" as const });
    const updated = await client.query(`UPDATE ${ctx.tables.tasks} SET status = 'revoked', generation = generation + 1, revoked_at = $1 WHERE task_ref = $2 AND status = 'active' RETURNING generation`, [revokedAt, task.taskRef]);
    const generation = updated.rows[0] ? num(updated.rows[0].generation) : undefined;
    if (generation === undefined) return onlineFail("STATUS_UNAVAILABLE");
    await client.query(`INSERT INTO ${ctx.tables.journal} (task_key, generation, revoked_at) VALUES ($1, $2, $3)`, [task.taskKey, generation, revokedAt]);
    await client.query(`UPDATE ${ctx.tables.meta} SET applied_seq = GREATEST(applied_seq, (SELECT COALESCE(MAX(seq), 0) FROM ${ctx.tables.journal})) WHERE id = 1`);
    await appendAuditEntry(ctx, client, { taskRef: task.taskRef, event: "task.revoked", origin: task.bound.aud, authorityId: task.bound.authorityId, generation, at: revokedAt });
    return pass(204, { taskRef: task.taskRef, generation, revokedAt, status: "revoked" as const });
  });
}

export function readTask(ctx: OnlineCtx, input: ReadTaskInput): Promise<OnlineResult<TaskView>> {
  return withReadTx(ctx.pool, async (client) => {
    const task = await loadTaskByRef(ctx, client, input.taskRef);
    const denied = manageAllowed(input.actor, task);
    if (denied || !task) return denied ?? onlineFail("NOT_FOUND");
    if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
    const rows = await client.query(`SELECT * FROM ${ctx.tables.receipts} WHERE task_key = $1 ORDER BY operation_id`, [task.taskKey]);
    const receipts = rows.rows.map((row) => rowToReceipt(row, task.taskRef));
    return pass(200, { taskRef: task.taskRef, status: task.status, generation: task.generation, revokedAt: task.revokedAt, bound: task.bound, receipts });
  });
}
