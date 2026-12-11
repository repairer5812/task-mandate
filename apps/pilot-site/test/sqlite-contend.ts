import { existsSync, writeFileSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openPilotStore } from "../src/store/online-store.js";
import { NOW } from "./fixture.js";

function say(line: string): void {
  writeSync(1, `${line}\n`);
}

function openFile(filename: string): DatabaseSync {
  const db = new DatabaseSync(filename, { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

function takeSeat(db: DatabaseSync): void {
  db.prepare("UPDATE online_seats SET remaining = remaining - 1 WHERE facility = ? AND slot = ?").run("room-3", "S1");
}

async function waitFor(path: string): Promise<void> {
  while (!existsSync(path)) await new Promise((resolve) => setTimeout(resolve, 20));
}

const [mode, filename, extra] = process.argv.slice(2);

if (mode === "hold" && filename) {
  const db = openFile(filename);
  db.exec("BEGIN IMMEDIATE");
  writeFileSync(`${filename}.holding`, String(process.pid));
  await waitFor(`${filename}.release`);
  takeSeat(db);
  db.exec("COMMIT");
  db.close();
} else if (mode === "decrement" && filename) {
  writeFileSync(`${filename}.ready`, String(process.pid));
  const db = openFile(filename);
  const start = Date.now();
  db.exec("BEGIN IMMEDIATE");
  const waited = Date.now() - start;
  takeSeat(db);
  db.exec("COMMIT");
  writeFileSync(`${filename}.waited`, String(waited));
  db.close();
} else if (mode === "commit" && filename && extra) {
  process.stdin.unref();
  // Processes of one site share the audit key. A different key would retire the parent's key on open.
  const shared = process.env.TM_TEST_AUDIT_KEY;
  const store = openPilotStore(filename, shared ? { auditKey: JSON.parse(shared) as JsonWebKey, now: () => NOW } : { allowEphemeralAuditKey: true, now: () => NOW });
  const result = await store.commitReservation({ receiptId: extra });
  say(JSON.stringify({ pid: process.pid, ok: result.ok, status: result.ok ? result.value.status : null, code: result.ok ? null : result.code }));
  store.close();
} else {
  say("usage");
  process.exit(2);
}
