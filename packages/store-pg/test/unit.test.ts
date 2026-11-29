import { generateKeyPairSync } from "node:crypto";
import { assertOnlineStore, TaskMandateError, thumbprint } from "@task-mandate/core";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { buildPgSchemaStatements, createPgOnlineStore, createPgStore, type PgPoolLike } from "../src/index.js";

const fakePool: PgPoolLike = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release() {} }) };

function privateKey(): JsonWebKey {
  return generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
}

function codeOf(run: () => void): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof TaskMandateError ? error.code : undefined;
  }
  return undefined;
}

describe("pg store config", () => {
  it("rejects a missing pool", () => {
    expect(codeOf(() => createPgStore(undefined as unknown as PgPoolLike))).toBe("CONFIG_INVALID");
    expect(codeOf(() => createPgOnlineStore({ query: async () => ({ rows: [], rowCount: 0 }) } as unknown as PgPoolLike, { auditPrivateKey: privateKey() }))).toBe("CONFIG_INVALID");
  });

  it("rejects a missing audit private key", () => {
    expect(codeOf(() => createPgOnlineStore(fakePool))).toBe("CONFIG_INVALID");
    expect(codeOf(() => createPgOnlineStore(fakePool, { auditPrivateKey: null as unknown as JsonWebKey }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => createPgOnlineStore(fakePool, { auditPrivateKey: "key" as unknown as JsonWebKey }))).toBe("CONFIG_INVALID");
  });

  it("rejects an invalid schema name", () => {
    expect(codeOf(() => buildPgSchemaStatements("bad-name"))).toBe("CONFIG_INVALID");
    expect(codeOf(() => createPgStore(fakePool, { schema: "1schema" }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => createPgOnlineStore(fakePool, { auditPrivateKey: privateKey(), schema: "has space" }))).toBe("CONFIG_INVALID");
  });

  it("builds BIGINT tables for timestamps, leaves, and the receipt index", () => {
    const sql = buildPgSchemaStatements("store_a").join("\n");
    for (const name of ["tm_nonces", "tm_actions", "tm_people", "tm_online_meta", "tm_online_tasks", "tm_online_chunks", "tm_online_nonces", "tm_online_budget", "tm_online_receipts", "tm_online_people", "tm_online_seats", "tm_online_keys", "tm_online_journal", "tm_online_audit_keys", "tm_online_audit_log"]) {
      expect(sql).toContain(name);
    }
    expect(sql).toContain(`"store_a"."tm_nonces"`);
    expect(sql).toContain("expires_at BIGINT");
    expect(sql).toContain("leaf_index BIGINT");
    expect(sql).toContain("applied_seq BIGINT");
    expect(sql).toContain("seq BIGINT GENERATED ALWAYS AS IDENTITY");
    expect(sql).toContain("receipt_id TEXT");
    expect(sql).toContain("idx_tm_online_audit_task");
    expect(sql).toContain("idx_tm_online_audit_receipt");
    expect(sql).toContain("tm_online_audit_keys");
    const nonce = buildPgSchemaStatements().find((statement) => statement.includes("tm_nonces"));
    expect(nonce).toContain("expires_at BIGINT");
    expect(nonce).not.toContain("INTEGER");
  });

  it("accepts a pg.Pool and an online store without v0 methods", async () => {
    const created = new Pool({ connectionString: "postgres://127.0.0.1/task_mandate_unused" });
    const pool: PgPoolLike = created;
    expect(typeof pool.query).toBe("function");
    expect(typeof pool.connect).toBe("function");
    await created.end();
    const store = createPgOnlineStore(fakePool, { auditPrivateKey: privateKey() });
    expect(() => assertOnlineStore(store)).not.toThrow();
    expect("claimNonce" in store).toBe(false);
    expect("consumeAction" in store).toBe(false);
    expect("refundAction" in store).toBe(false);
    expect("claimPersonSlot" in store).toBe(false);
    expect(store.auditKeyId).toBe(await thumbprint(store.auditPublicKey));
  });
});
