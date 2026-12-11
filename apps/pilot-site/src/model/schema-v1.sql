CREATE TABLE IF NOT EXISTS online_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  applied_seq INTEGER NOT NULL,
  writes_open INTEGER NOT NULL,
  outage INTEGER NOT NULL
);

INSERT INTO online_meta (id, applied_seq, writes_open, outage)
VALUES (1, 0, 1, 0)
ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS online_tasks (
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
  tbeg INTEGER NOT NULL,
  tend INTEGER NOT NULL,
  max_actions INTEGER NOT NULL,
  status TEXT NOT NULL,
  generation INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS online_chunks (
  task_key TEXT NOT NULL,
  jti TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  nbf INTEGER NOT NULL,
  exp INTEGER NOT NULL,
  PRIMARY KEY (task_key, jti)
);

CREATE TABLE IF NOT EXISTS online_nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  task_key TEXT
);

-- idx_online_nonces_task is created in db.ts after task_key is added to a 0.3.0 table.

CREATE TABLE IF NOT EXISTS online_budget (
  task_key TEXT PRIMARY KEY,
  pending INTEGER NOT NULL,
  confirmed INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS online_receipts (
  task_key TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL UNIQUE,
  content_hash TEXT NOT NULL,
  generation INTEGER NOT NULL,
  status TEXT NOT NULL,
  facility TEXT NOT NULL,
  slot TEXT NOT NULL,
  seats INTEGER NOT NULL,
  chunk_exp INTEGER NOT NULL,
  PRIMARY KEY (task_key, operation_id)
);

CREATE TABLE IF NOT EXISTS online_people (
  person_key TEXT PRIMARY KEY,
  state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS online_seats (
  facility TEXT NOT NULL,
  slot TEXT NOT NULL,
  remaining INTEGER NOT NULL,
  capacity INTEGER NOT NULL,
  PRIMARY KEY (facility, slot)
);

CREATE TABLE IF NOT EXISTS online_keys (
  key_id TEXT PRIMARY KEY,
  active INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS online_journal (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_key TEXT NOT NULL,
  generation INTEGER NOT NULL,
  revoked_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS online_audit_log (
  leaf_index INTEGER PRIMARY KEY,
  task_ref TEXT NOT NULL,
  task_seq INTEGER NOT NULL,
  prev_task_hash TEXT NOT NULL,
  event TEXT NOT NULL,
  origin TEXT NOT NULL,
  authority_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  at INTEGER NOT NULL,
  body_json TEXT NOT NULL,
  leaf_hash TEXT NOT NULL,
  key_id TEXT NOT NULL,
  signature TEXT NOT NULL,
  receipt_id TEXT,
  UNIQUE (task_ref, task_seq)
);

CREATE INDEX IF NOT EXISTS idx_online_audit_task ON online_audit_log (task_ref, task_seq);
CREATE INDEX IF NOT EXISTS idx_online_audit_receipt ON online_audit_log (receipt_id, event);

CREATE TABLE IF NOT EXISTS online_audit_keys (
  key_id TEXT PRIMARY KEY,
  public_jwk TEXT NOT NULL,
  active INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  retired_at_tree_size INTEGER
);
