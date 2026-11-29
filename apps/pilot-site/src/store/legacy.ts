import type { DatabaseSync } from "node:sqlite";
import { one, personKeyOf, text } from "./db.js";

/** Read a v0 person row that still stores displaced tasks under `finished`. */
export function readLegacyPerson(db: DatabaseSync, personKey: string): { current?: unknown; displaced?: unknown } | undefined {
  const table = one(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'people'");
  if (!table) return undefined;
  const row = one(db, "SELECT state FROM people WHERE person_key = ?", personKeyOf(personKey)) ?? (personKey.includes("\u0000") ? undefined : one(db, "SELECT state FROM people WHERE person_key = ?", personKey));
  if (!row) return undefined;
  const stored = JSON.parse(text(row.state)) as { current?: unknown; finished?: unknown; displaced?: unknown };
  return { current: stored.current, displaced: stored.finished ?? stored.displaced };
}
