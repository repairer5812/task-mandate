import { assertPool, checkedSchema, tbl } from "./sql.js";
import type { PgPoolLike } from "./types.js";

/** Pure SQL for the v0 and online tables. Timestamp and log indexes are BIGINT. */
export function buildPgSchemaStatements(schema?: string): string[] {
  const checked = checkedSchema(schema);
  const t = (name: string) => tbl(checked, name);
  const statements: string[] = [];
  if (checked) statements.push(`CREATE SCHEMA IF NOT EXISTS "${checked}"`);
  statements.push(
    `CREATE TABLE IF NOT EXISTS ${t("tm_nonces")} (nonce TEXT PRIMARY KEY, expires_at BIGINT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_actions")} (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at BIGINT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_people")} (person_key TEXT PRIMARY KEY, state TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_meta")} (id INTEGER PRIMARY KEY CHECK (id = 1), applied_seq BIGINT NOT NULL, writes_open BOOLEAN NOT NULL DEFAULT TRUE, outage BOOLEAN NOT NULL DEFAULT FALSE, audit_tree_size BIGINT NOT NULL DEFAULT 0, audit_root_hash TEXT NOT NULL DEFAULT '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU')`,
    `INSERT INTO ${t("tm_online_meta")} (id, applied_seq, writes_open, outage) VALUES (1, 0, TRUE, FALSE) ON CONFLICT (id) DO NOTHING`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_tasks")} (
      task_key TEXT PRIMARY KEY,
      task_ref TEXT NOT NULL UNIQUE,
      authority_id TEXT NOT NULL,
      aud TEXT NOT NULL,
      iss TEXT NOT NULL,
      sub TEXT NOT NULL,
      tid TEXT NOT NULL,
      owner_iss TEXT NOT NULL,
      owner_sub TEXT NOT NULL,
      principal_thumb TEXT NOT NULL,
      agent_key_id TEXT NOT NULL,
      task_type TEXT NOT NULL,
      resource TEXT NOT NULL,
      params_json TEXT NOT NULL,
      constraints_json TEXT NOT NULL,
      tbeg BIGINT NOT NULL,
      tend BIGINT NOT NULL,
      max_actions INTEGER NOT NULL,
      status TEXT NOT NULL,
      generation INTEGER NOT NULL,
      revoked_at BIGINT
    )`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_chunks")} (task_key TEXT NOT NULL, jti TEXT NOT NULL, token_hash TEXT NOT NULL, nbf BIGINT NOT NULL, exp BIGINT NOT NULL, PRIMARY KEY (task_key, jti))`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_nonces")} (nonce TEXT PRIMARY KEY, expires_at BIGINT NOT NULL, task_key TEXT)`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_budget")} (task_key TEXT PRIMARY KEY, pending INTEGER NOT NULL, confirmed INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_receipts")} (
      task_key TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      receipt_id TEXT NOT NULL UNIQUE,
      content_hash TEXT NOT NULL,
      generation INTEGER NOT NULL,
      status TEXT NOT NULL,
      facility TEXT NOT NULL,
      slot TEXT NOT NULL,
      seats INTEGER NOT NULL,
      chunk_exp BIGINT NOT NULL,
      PRIMARY KEY (task_key, operation_id)
    )`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_people")} (person_key TEXT PRIMARY KEY, state TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_seats")} (facility TEXT NOT NULL, slot TEXT NOT NULL, remaining INTEGER NOT NULL, capacity INTEGER NOT NULL, PRIMARY KEY (facility, slot))`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_keys")} (key_id TEXT PRIMARY KEY, active BOOLEAN NOT NULL DEFAULT TRUE)`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_journal")} (seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, task_key TEXT NOT NULL, generation INTEGER NOT NULL, revoked_at BIGINT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_audit_keys")} (key_id TEXT PRIMARY KEY, public_key_json TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE, created_at BIGINT NOT NULL, retired_at_tree_size BIGINT)`,
    `CREATE TABLE IF NOT EXISTS ${t("tm_online_audit_log")} (
      leaf_index BIGINT PRIMARY KEY,
      task_ref TEXT NOT NULL,
      task_seq INTEGER NOT NULL,
      prev_task_hash TEXT NOT NULL,
      event TEXT NOT NULL,
      origin TEXT NOT NULL,
      authority_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      at BIGINT NOT NULL,
      receipt_id TEXT,
      body_json TEXT NOT NULL,
      leaf_hash TEXT NOT NULL,
      key_id TEXT NOT NULL,
      signature TEXT NOT NULL,
      UNIQUE (task_ref, task_seq)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_tm_online_audit_task ON ${t("tm_online_audit_log")} (task_ref, task_seq)`,
    `CREATE INDEX IF NOT EXISTS idx_tm_online_audit_receipt ON ${t("tm_online_audit_log")} (receipt_id)`,
    `ALTER TABLE ${t("tm_online_meta")} ADD COLUMN IF NOT EXISTS audit_tree_size BIGINT NOT NULL DEFAULT 0`,
    `ALTER TABLE ${t("tm_online_meta")} ADD COLUMN IF NOT EXISTS audit_root_hash TEXT NOT NULL DEFAULT '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU'`,
    `ALTER TABLE ${t("tm_online_nonces")} ADD COLUMN IF NOT EXISTS task_key TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_tm_online_nonces_task ON ${t("tm_online_nonces")} (task_key, expires_at)`,
    `ALTER TABLE ${t("tm_online_audit_keys")} ADD COLUMN IF NOT EXISTS retired_at_tree_size BIGINT`,
  );
  return statements;
}

export async function ensurePgSchema(pool: PgPoolLike, options?: { schema?: string }): Promise<void> {
  assertPool(pool);
  for (const statement of buildPgSchemaStatements(options?.schema)) await pool.query(statement);
}
