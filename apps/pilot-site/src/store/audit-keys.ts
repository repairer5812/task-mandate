import { canonicalJson, TaskMandateError } from "@task-mandate/core";
import type { AuditSigner } from "./audit.js";
import { many, nowSec, num, one, type PilotCtx, text } from "./db.js";

export interface PilotAuditKey {
  keyId: string;
  publicKey: JsonWebKey;
  status: "active" | "retired";
  retiredAtTreeSize?: number;
}

/** Remember a signing key. The leaf count at rotation is kept on the key that stops signing. */
export function registerAuditKey(ctx: PilotCtx, signer: AuditSigner): void {
  const publicJwk = canonicalJson(signer.publicKey);
  const sizeRow = one(ctx.db, "SELECT COUNT(*) AS n FROM online_audit_log");
  const size = sizeRow ? num(sizeRow.n) : 0;
  const existing = one(ctx.db, "SELECT active FROM online_audit_keys WHERE key_id = ?", signer.keyId);
  // A retired key stays retired. Reactivating it would let an old instance erase the rotation point.
  if (existing && num(existing.active) !== 1) throw new TaskMandateError("CONFIG_INVALID", "this audit key was retired; configure the current key");
  if (!existing) {
    ctx.db.prepare("INSERT INTO online_audit_keys (key_id, public_jwk, active, created_at) VALUES (?, ?, 1, ?)").run(signer.keyId, publicJwk, nowSec(ctx));
  }
  ctx.db.prepare("UPDATE online_audit_keys SET active = 0, retired_at_tree_size = COALESCE(retired_at_tree_size, ?) WHERE key_id != ? AND active = 1").run(size, signer.keyId);
}

/** Audit keys oldest first, with the tree size recorded when each key was retired. */
export function listAuditKeys(ctx: PilotCtx): PilotAuditKey[] {
  return many(ctx.db, "SELECT key_id, public_jwk, active, retired_at_tree_size FROM online_audit_keys ORDER BY created_at ASC, key_id ASC").map((row) => {
    const active = num(row.active) === 1;
    const key: PilotAuditKey = { keyId: text(row.key_id), publicKey: JSON.parse(text(row.public_jwk)) as JsonWebKey, status: active ? "active" : "retired" };
    if (!active && row.retired_at_tree_size !== null && row.retired_at_tree_size !== undefined) key.retiredAtTreeSize = num(row.retired_at_tree_size);
    return key;
  });
}

/** Public audit keys, oldest first. `key_id` breaks ties inside the same second. */
export function listAuditPublicKeys(ctx: PilotCtx): JsonWebKey[] {
  return many(ctx.db, "SELECT public_jwk FROM online_audit_keys ORDER BY created_at ASC, key_id ASC").map((row) => JSON.parse(text(row.public_jwk)) as JsonWebKey);
}
