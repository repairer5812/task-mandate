import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createWorld, SITE, taskRefOf } from "./fixture.js";

function count(filename: string, table: "online_tasks" | "online_chunks"): number {
  const db = new DatabaseSync(filename);
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number | bigint };
    return Number(row.n);
  } finally {
    db.close();
  }
}

describe("management origin", () => {
  it("rejects a mismatched Origin on create, chunk register, and revoke", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "origin" });
      const evil = { authorization: `Bearer ${world.session}`, origin: "https://evil.example", "content-type": "application/json" };
      const created = await world.app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: evil, body: JSON.stringify({ consent: true, mandate: token }) });
      expect(created.status).toBe(401);
      expect(await created.json()).toMatchObject({ code: "AUTH_REQUIRED" });
      expect(created.headers.get("set-cookie")).toBeNull();
      expect(count(world.filename, "online_tasks")).toBe(0);

      const taskRef = await taskRefOf(await world.register(token));
      const chunk = await world.app.request(`${SITE}/pilot/v1/tasks/${taskRef}/chunks`, { method: "POST", headers: evil, body: JSON.stringify({ mandate: token }) });
      expect(chunk.status).toBe(401);
      expect(await chunk.json()).toMatchObject({ code: "AUTH_REQUIRED" });
      expect(count(world.filename, "online_chunks")).toBe(0);

      const revoked = await world.app.request(`${SITE}/pilot/v1/tasks/${taskRef}/revoke`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: "https://evil.example" }, body: "{}" });
      expect(revoked.status).toBe(401);
      expect(await revoked.json()).toMatchObject({ code: "AUTH_REQUIRED" });
      const issuer = await world.app.request(`${SITE}/pilot/v1/tasks/${taskRef}/revoke`, { method: "POST", headers: { authorization: `Bearer ${world.issuerSession}`, origin: "https://evil.example" }, body: "{}" });
      expect(issuer.status).toBe(401);
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "active", generation: 1 });

      const read = await world.app.request(`${SITE}/pilot/v1/tasks/${taskRef}`, { headers: { authorization: `Bearer ${world.session}`, origin: "https://evil.example" } });
      expect(read.status).toBe(200);
      expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    } finally {
      world.close();
    }
  });

  it("accepts a bearer when Origin is absent and does not set a cookie", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "no-origin" });
      const created = await world.app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, "content-type": "application/json" }, body: JSON.stringify({ consent: true, mandate: token }) });
      expect(created.status).toBe(201);
      expect(created.headers.get("set-cookie")).toBeNull();
      const taskRef = await taskRefOf(created);
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "active", generation: 1 });
    } finally {
      world.close();
    }
  });
});
