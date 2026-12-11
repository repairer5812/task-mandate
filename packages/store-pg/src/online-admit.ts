import { type AdmitInput, type OnlineReceipt, type OnlineResult, onlineFail, sameBound } from "@task-mandate/core";
import { applyPersonClaim, digestKey } from "@task-mandate/core/internal";
import { keysActive } from "./online-access.js";
import { journalHas, loadTaskByKey, nonceLock, nowSec, type OnlineCtx, personLock, rowToReceipt, storedTaskKey, taskLock, writesOpen } from "./online-ctx.js";
import { advisoryLock, num, one, parsePersonState, pref, text, withTx } from "./sql.js";

function finish(receipt: OnlineReceipt): OnlineResult<OnlineReceipt> {
  return { ok: true, httpStatus: receipt.status === "pending" ? 202 : 200, value: receipt };
}

export function admit(ctx: OnlineCtx, input: AdmitInput): Promise<OnlineResult<OnlineReceipt>> {
  return digestKey(input.personKey ?? "").then((personDigest) =>
    withTx(ctx.pool, async (client) => {
      if (!(await writesOpen(ctx, client))) return onlineFail("STATUS_UNAVAILABLE");
      const key = storedTaskKey(ctx, input.bound);
      await advisoryLock(client, taskLock(ctx, key));
      const task = await loadTaskByKey(ctx, client, key, true);
      if (!task) return onlineFail((await journalHas(ctx, client, key)) ? "TASK_REVOKED" : "TASK_INACTIVE");
      if (task.status === "revoked") return onlineFail("TASK_REVOKED");
      if (!(await keysActive(ctx, client, task.bound))) return onlineFail("KEY_INACTIVE");
      if (!sameBound(task.bound, input.bound)) return onlineFail("TASK_NOT_ALLOWED");
      const chunk = await one(client, `SELECT token_hash, nbf, exp FROM ${ctx.tables.chunks} WHERE task_key = $1 AND jti = $2`, [key, input.jti]);
      if (!chunk || text(chunk.token_hash) !== input.tokenHash) return onlineFail("CHUNK_UNREGISTERED");
      const now = nowSec(ctx);
      const skew = input.clockSkewSec;
      if (now < num(chunk.nbf) - skew) return onlineFail("NOT_YET_VALID");
      if (now >= num(chunk.exp) + skew || now >= task.bound.tend + skew) return onlineFail("EXPIRED");

      const nonce = pref(ctx.prefix, input.nonce);
      await advisoryLock(client, nonceLock(ctx, nonce));
      const nonceRow = await one(client, `SELECT expires_at FROM ${ctx.tables.nonces} WHERE nonce = $1`, [nonce]);
      if (nonceRow && num(nonceRow.expires_at) > now) return onlineFail("REPLAY");
      const taskLive = await one(client, `SELECT COUNT(*)::bigint AS n FROM ${ctx.tables.nonces} WHERE task_key = $1 AND expires_at > $2`, [key, now]);
      if ((taskLive ? num(taskLive.n) : 0) >= ctx.maxNoncesPerTask) return onlineFail("LIMIT_EXCEEDED");
      const live = await one(client, `SELECT COUNT(*)::bigint AS n FROM ${ctx.tables.nonces} WHERE expires_at > $1`, [now]);
      const total = await one(client, `SELECT COUNT(*)::bigint AS n FROM ${ctx.tables.nonces}`);
      const liveCount = live ? num(live.n) : 0;
      const totalCount = total ? num(total.n) : 0;
      if (liveCount >= ctx.maxNonces || (nonceRow === undefined && totalCount >= ctx.maxNonces)) return onlineFail("STATUS_UNAVAILABLE");
      const claimed = await client.query(
        `INSERT INTO ${ctx.tables.nonces} AS stored (nonce, expires_at, task_key) VALUES ($1, $2, $3)
         ON CONFLICT (nonce) DO UPDATE SET expires_at = EXCLUDED.expires_at, task_key = EXCLUDED.task_key
         WHERE stored.expires_at <= $4
         RETURNING stored.nonce`,
        [nonce, now + Math.max(input.nonceTtlSec, 1), key, now],
      );
      if (claimed.rows.length !== 1) return onlineFail("REPLAY");

      const existing = await one(client, `SELECT * FROM ${ctx.tables.receipts} WHERE task_key = $1 AND operation_id = $2`, [key, input.operationId]);
      if (existing) {
        if (text(existing.content_hash) !== input.contentHash) return onlineFail("IDEMPOTENCY_CONFLICT");
        return finish(rowToReceipt(existing, task.taskRef));
      }
      const attempts = await one(client, `SELECT COUNT(*)::bigint AS n FROM ${ctx.tables.receipts} WHERE task_key = $1`, [key]);
      if ((attempts ? num(attempts.n) : 0) >= task.bound.maxActions * 8) return onlineFail("LIMIT_EXCEEDED");
      const budget = await one(client, `SELECT pending, confirmed FROM ${ctx.tables.budget} WHERE task_key = $1 FOR UPDATE`, [key]);
      const pending = budget ? num(budget.pending) : 0;
      const confirmed = budget ? num(budget.confirmed) : 0;
      if (pending + confirmed >= task.bound.maxActions) return onlineFail("LIMIT_EXCEEDED");

      if (input.onePerPerson) {
        if (!input.personKey) return onlineFail("PERSON_REQUIRED");
        const personKey = pref(ctx.prefix, personDigest);
        await advisoryLock(client, personLock(ctx, personKey));
        const row = await one(client, `SELECT state FROM ${ctx.tables.people} WHERE person_key = $1 FOR UPDATE`, [personKey]);
        const current = row ? parsePersonState(text(row.state)) : undefined;
        const applied = applyPersonClaim(current, { taskKey: input.taskSlotKey, agentKeyId: input.bound.agentKeyId, taskBegin: input.bound.tbeg, expiresAt: input.bound.tend + skew, now, minSwitchSec: input.minSwitchSec });
        await client.query(
          `INSERT INTO ${ctx.tables.people} (person_key, state) VALUES ($1, $2)
           ON CONFLICT (person_key) DO UPDATE SET state = EXCLUDED.state`,
          [personKey, JSON.stringify(applied.state)],
        );
        if (applied.result === "superseded") return onlineFail("SUPERSEDED");
      }

      const receiptId = crypto.randomUUID();
      await client.query(`UPDATE ${ctx.tables.budget} SET pending = pending + 1 WHERE task_key = $1`, [key]);
      await client.query(
        `INSERT INTO ${ctx.tables.receipts} (task_key, operation_id, receipt_id, content_hash, generation, status, facility, slot, seats, chunk_exp)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, $9)`,
        [key, input.operationId, receiptId, input.contentHash, task.generation, input.facility, input.slot, input.seats, num(chunk.exp)],
      );
      const stored = await one(client, `SELECT * FROM ${ctx.tables.receipts} WHERE receipt_id = $1`, [receiptId]);
      if (!stored) return onlineFail("STATUS_UNAVAILABLE");
      return finish(rowToReceipt(stored, task.taskRef));
    }),
  );
}
