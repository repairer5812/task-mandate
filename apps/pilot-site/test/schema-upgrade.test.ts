// A database created by 0.3.0 must open under 0.4.0 and gain the new columns and index.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/store/db.js";

describe("SQLite schema upgrade from 0.3.0", () => {
  it("opens a 0.3.0 database and adds task_key, its index, and retired_at_tree_size", () => {
    const filename = join(mkdtempSync(join(tmpdir(), "pilot-upgrade-")), "state.sqlite");
    const old = new DatabaseSync(filename);
    old.exec(readFileSync(new URL("./schema-0.3.0.sql", import.meta.url), "utf8"));
    old.close();
    const db = openDatabase(filename);
    try {
      const nonceColumns = (db.prepare("PRAGMA table_info(online_nonces)").all() as Array<{ name: string }>).map((row) => row.name);
      expect(nonceColumns).toContain("task_key");
      const keyColumns = (db.prepare("PRAGMA table_info(online_audit_keys)").all() as Array<{ name: string }>).map((row) => row.name);
      expect(keyColumns).toContain("retired_at_tree_size");
      const index = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_online_nonces_task'").get();
      expect(index).toBeDefined();
    } finally {
      db.close();
    }
  });
});
