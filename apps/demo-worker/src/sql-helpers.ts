export interface SqlRows {
  toArray(): Record<string, unknown>[];
}

export interface Sql {
  exec(query: string, ...bindings: unknown[]): SqlRows & Iterable<Record<string, unknown>>;
}

export function num(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) throw new Error("stored value is not a number");
  return parsed;
}

export function one(sql: Sql, query: string, ...bindings: unknown[]): Record<string, unknown> | undefined {
  return sql.exec(query, ...bindings).toArray()[0];
}
