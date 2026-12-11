import { type OnlineActor, type OnlineBound, onlineFail, onlineKeyIds } from "@task-mandate/core";
import { keyId, type OnlineCtx, type TaskRow } from "./online-ctx.js";
import { one } from "./sql.js";
import type { PgClientLike } from "./types.js";

export function createAllowed(actor: OnlineActor, bound: OnlineBound): boolean {
  if (actor.kind === "owner") return actor.iss === bound.ownerIss && actor.sub === bound.ownerSub;
  if (actor.kind === "issuer") return actor.iss === bound.ownerIss && actor.aud === bound.aud;
  return false;
}

/** Agent credentials are 401. A different owner and a missing row are both 404. */
export function manageAllowed(actor: OnlineActor, task: TaskRow | undefined): ReturnType<typeof onlineFail> | undefined {
  if (actor.kind === "agent") return onlineFail("AUTH_REQUIRED");
  if (!task || !createAllowed(actor, task.bound)) return onlineFail("NOT_FOUND");
  return undefined;
}

export async function keysActive(ctx: OnlineCtx, client: PgClientLike, bound: OnlineBound): Promise<boolean> {
  const ids = onlineKeyIds(bound);
  for (const id of [ids.principal, ids.agent, ids.binding]) {
    const row = await one(client, `SELECT active FROM ${ctx.tables.keys} WHERE key_id = $1 FOR SHARE`, [keyId(ctx, id)]);
    if (row?.active !== true) return false;
  }
  return true;
}

/** Insert missing key rows. An already inactive key stays inactive. */
export async function activateNewKeys(ctx: OnlineCtx, client: PgClientLike, bound: OnlineBound): Promise<boolean> {
  const ids = onlineKeyIds(bound);
  const sorted = [ids.principal, ids.agent, ids.binding].sort();
  const items: Array<{ storedId: string; active: unknown }> = [];
  for (const id of sorted) {
    const storedId = keyId(ctx, id);
    const row = await one(client, `SELECT active FROM ${ctx.tables.keys} WHERE key_id = $1 FOR SHARE`, [storedId]);
    items.push({ storedId, active: row?.active });
  }
  if (items.some((item) => item.active !== undefined && item.active !== true)) return false;
  for (const item of items) {
    if (item.active === undefined) {
      await client.query(`INSERT INTO ${ctx.tables.keys} (key_id, active) VALUES ($1, TRUE) ON CONFLICT (key_id) DO NOTHING`, [item.storedId]);
      const recheck = await one(client, `SELECT active FROM ${ctx.tables.keys} WHERE key_id = $1 FOR SHARE`, [item.storedId]);
      if (recheck?.active !== true) return false;
    }
  }
  return true;
}
