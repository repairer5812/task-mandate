import type { DatabaseSync } from "node:sqlite";
import { type OnlineActor, type OnlineBound, onlineFail, onlineKeyIds } from "@task-mandate/core";
import { num, one, type TaskRow } from "./db.js";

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

export function keysActive(db: DatabaseSync, bound: OnlineBound): boolean {
  const ids = onlineKeyIds(bound);
  for (const id of [ids.principal, ids.agent, ids.binding]) {
    const row = one(db, "SELECT active FROM online_keys WHERE key_id = ?", id);
    if (!row || num(row.active) !== 1) return false;
  }
  return true;
}

/** Insert missing key rows. An already inactive key stays inactive. */
export function activateNewKeys(db: DatabaseSync, bound: OnlineBound): boolean {
  const ids = onlineKeyIds(bound);
  const rows = [ids.principal, ids.agent, ids.binding].map((id) => ({ id, row: one(db, "SELECT active FROM online_keys WHERE key_id = ?", id) }));
  if (rows.some((item) => item.row && num(item.row.active) !== 1)) return false;
  for (const item of rows) {
    if (!item.row) db.prepare("INSERT INTO online_keys (key_id, active) VALUES (?, 1)").run(item.id);
  }
  return true;
}
