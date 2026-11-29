import { canonicalJson } from "@task-mandate/core";
import type { AuditSigner } from "./audit.js";
import { many, nowSec, one, type PilotCtx, text } from "./db.js";

/** Remember a signing key. Older rows stay in the table so previous signatures remain verifiable. */
export function registerAuditKey(ctx: PilotCtx, signer: AuditSigner): void {
  const publicJwk = canonicalJson(signer.publicKey);
  const existing = one(ctx.db, "SELECT key_id FROM online_audit_keys WHERE key_id = ?", signer.keyId);
  if (!existing) {
    ctx.db.prepare("INSERT INTO online_audit_keys (key_id, public_jwk, active, created_at) VALUES (?, ?, 1, ?)").run(signer.keyId, publicJwk, nowSec(ctx));
  } else {
    ctx.db.prepare("UPDATE online_audit_keys SET active = 1 WHERE key_id = ?").run(signer.keyId);
  }
  ctx.db.prepare("UPDATE online_audit_keys SET active = 0 WHERE key_id != ?").run(signer.keyId);
}

/** Public audit keys, oldest first. `key_id` breaks ties inside the same second. */
export function listAuditPublicKeys(ctx: PilotCtx): JsonWebKey[] {
  return many(ctx.db, "SELECT public_jwk FROM online_audit_keys ORDER BY created_at ASC, key_id ASC").map((row) => JSON.parse(text(row.public_jwk)) as JsonWebKey);
}
