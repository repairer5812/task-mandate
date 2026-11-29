import { many, num, one, type PilotCtx, text } from "./db.js";

/** Leaf hashes for Merkle proofs. Reuse the cache only when `COUNT(*)` and the last primary-key hash still match. */
export function verifiedLeafHashes(ctx: PilotCtx): string[] {
  const countRow = one(ctx.db, "SELECT COUNT(*) AS n FROM online_audit_log");
  const count = countRow ? num(countRow.n) : 0;
  const last = count === 0 ? undefined : one(ctx.db, "SELECT leaf_hash FROM online_audit_log WHERE leaf_index = ?", count - 1);
  const lastHash = last ? text(last.leaf_hash) : undefined;
  const cache = ctx.leafHashes;
  if (cache && cache.length === count && (count === 0 || cache[count - 1] === lastHash)) return cache;
  const hashes = many(ctx.db, "SELECT leaf_hash FROM online_audit_log ORDER BY leaf_index ASC").map((row) => text(row.leaf_hash));
  ctx.leafHashes = hashes;
  return hashes;
}

/** Extend a cache that already matches the row about to be inserted. A gap drops the cache. */
export function noteLeafHash(ctx: PilotCtx, leafIndex: number, leafHash: string): void {
  const cache = ctx.leafHashes;
  if (cache && cache.length === leafIndex) cache.push(leafHash);
  else ctx.leafHashes = undefined;
}
