import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { admitDirect, createWorld, NOW, reservationJson, taskRefOf } from "./fixture.js";

function cell(filename: string, sql: string): number {
  const db = new DatabaseSync(filename);
  try {
    const row = db.prepare(sql).get() as Record<string, number | bigint> | undefined;
    return row ? Number(Object.values(row)[0]) : 0;
  } finally {
    db.close();
  }
}

function dropRevokedRow(filename: string, taskRef: string): void {
  const db = new DatabaseSync(filename);
  db.exec("BEGIN IMMEDIATE");
  db.prepare("DELETE FROM online_budget WHERE task_key IN (SELECT task_key FROM online_journal)").run();
  db.prepare("DELETE FROM online_chunks WHERE task_key IN (SELECT task_key FROM online_journal)").run();
  db.prepare("DELETE FROM online_tasks WHERE task_ref = ?").run(taskRef);
  db.exec("COMMIT");
  db.close();
}

describe("revocation retention", () => {
  it("does not let a short chunk or a claimed tend remove the revoked task", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "short", durationSec: 60 });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      const tend = cell(world.filename, "SELECT tend FROM online_tasks");
      const shorter = await world.issue({ jti: "claimed", durationSec: 60, taskEnd: new Date(NOW.getTime() + 3_600_000) });
      const claimed = await world.register(shorter);
      expect(claimed.status).toBe(403);
      expect(await claimed.json()).toMatchObject({ code: "TASK_NOT_ALLOWED" });
      expect(cell(world.filename, "SELECT tend FROM online_tasks")).toBe(tend);
      expect((await world.revoke(taskRef)).status).toBe(204);
      world.setNow(new Date(NOW.getTime() + 120_000));
      world.store.cleanup(30);
      expect(cell(world.filename, "SELECT COUNT(*) FROM online_chunks")).toBe(0);
      expect(cell(world.filename, "SELECT COUNT(*) FROM online_tasks")).toBe(1);
      expect(cell(world.filename, "SELECT tend FROM online_tasks")).toBe(tend);
      expect(cell(world.filename, "SELECT COUNT(*) FROM online_journal")).toBe(1);
      const late = await admitDirect(world, token, "after-chunk");
      expect(late.ok).toBe(false);
      if (!late.ok) expect(late.code).toBe("TASK_REVOKED");
      world.setNow(new Date(NOW.getTime() + 90_000_000));
      world.store.cleanup(30);
      expect(cell(world.filename, "SELECT COUNT(*) FROM online_tasks")).toBe(1);
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "revoked", generation: 2 });
      expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    } finally {
      world.close();
    }
  });

  it("rejects register and admit from the revoke journal when the task row is gone", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "tombstone" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      expect((await world.revoke(taskRef)).status).toBe(204);
      dropRevokedRow(world.filename, taskRef);
      expect(cell(world.filename, "SELECT COUNT(*) FROM online_tasks")).toBe(0);
      expect(cell(world.filename, "SELECT COUNT(*) FROM online_journal")).toBe(1);
      const registered = await world.register(token);
      expect(registered.status).toBe(403);
      expect(await registered.json()).toMatchObject({ code: "TASK_REVOKED" });
      const used = await world.reserve(await world.sign(token, reservationJson("after-delete")));
      expect(used.status).toBe(403);
      expect(await used.json()).toMatchObject({ code: "TASK_REVOKED" });
      const fresh = await world.issue({ jti: "other-tid", taskId: "task-2" });
      expect((await world.register(fresh)).status).toBe(201);
      expect(cell(world.filename, "SELECT COUNT(*) FROM online_tasks")).toBe(1);
      expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    } finally {
      world.close();
    }
  });
});
