import { DatabaseSync } from "node:sqlite";
import { ONLINE_ERROR_VERSION } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { createWorld, reservationJson, taskRefOf } from "./fixture.js";

function replaceHash(filename: string, operationId: string): number {
  const db = new DatabaseSync(filename);
  try {
    const changed = db.prepare("UPDATE online_receipts SET content_hash = ? WHERE operation_id = ?").run("stored-fingerprint-differs", operationId);
    db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    return Number(changed.changes);
  } finally {
    db.close();
  }
}

describe("reservation idempotency over HTTP", () => {
  it("returns 409 when the stored fingerprint differs from the signed body", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "http-409" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      const first = await world.reserve(await world.sign(token, reservationJson("op-same")));
      expect(first.status).toBe(200);
      const receiptId = ((await first.json()) as { receiptId: string }).receiptId;
      expect(replaceHash(world.filename, "op-same")).toBe(1);
      const signed = await world.sign(token, reservationJson("op-same"));
      const bytes = new Uint8Array(await signed.arrayBuffer());
      const send = () => {
        const copy = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(copy).set(bytes);
        return new Request(signed.url, { method: "POST", headers: new Headers(signed.headers), body: copy });
      };
      const conflict = await world.app.request(send());
      expect(conflict.status).toBe(409);
      const payload = (await conflict.json()) as { version: string; code: string; request_id: string };
      expect(payload).toMatchObject({ version: ONLINE_ERROR_VERSION, code: "IDEMPOTENCY_CONFLICT" });
      expect(payload.request_id.length).toBeGreaterThan(0);
      const replay = await world.app.request(send());
      expect(replay.status).toBe(403);
      expect(await replay.json()).toMatchObject({ code: "REPLAY" });
      expect(world.store.inspect(taskRef)).toMatchObject({ pending: 0, confirmed: 1, receipts: [expect.objectContaining({ receiptId, status: "confirmed" })] });
      expect(world.store.seatRemaining("room-3", "S1")).toBe(3);
    } finally {
      world.close();
    }
  });

  it("returns TASK_NOT_ALLOWED before idempotency when the seat count differs", async () => {
    const world = await createWorld();
    try {
      const token = await world.issue({ jti: "http-order" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      const first = await world.reserve(await world.sign(token, reservationJson("op-same")));
      expect(first.status).toBe(200);
      const denied = await world.reserve(await world.sign(token, reservationJson("op-same", { seats: 2 })));
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ code: "TASK_NOT_ALLOWED" });
      expect(world.store.inspect(taskRef)).toMatchObject({ pending: 0, confirmed: 1 });
      expect(world.store.seatRemaining("room-3", "S1")).toBe(3);
    } finally {
      world.close();
    }
  });
});
