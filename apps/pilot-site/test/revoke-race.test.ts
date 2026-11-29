import { describe, expect, it } from "vitest";
import { createWorld, HANDLER_SECRET, reservationJson, taskRefOf } from "./fixture.js";

describe("revoke and reservation order", () => {
  it("spends nothing when revoke commits before admit", async () => {
    const world = await createWorld();
    const token = await world.issue({ jti: "revoke-first" });
    const taskRef = await taskRefOf(await world.register(token));
    expect((await world.chunk(taskRef, token)).status).toBe(204);
    expect((await world.revoke(taskRef)).status).toBe(204);
    const denied = await world.reserve(await world.sign(token, reservationJson("late")));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "TASK_REVOKED" });
    expect(world.store.inspect(taskRef)).toMatchObject({ pending: 0, confirmed: 0 });
    expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    world.close();
  });

  it("aborts a pending receipt once when revoke commits before the seat", async () => {
    const world = await createWorld();
    const token = await world.issue({ jti: "revoke-middle" });
    const taskRef = await taskRefOf(await world.register(token));
    expect((await world.chunk(taskRef, token)).status).toBe(204);
    const admitted = await world.reserve(await world.sign(token, reservationJson("pending")), new Headers({ "x-pilot-defer": HANDLER_SECRET }));
    expect(admitted.status).toBe(202);
    const receipt = (await admitted.json()) as { receiptId: string; status: string };
    expect(receipt.status).toBe("pending");
    expect((await world.revoke(taskRef)).status).toBe(204);
    const committed = await world.commit(receipt.receiptId);
    expect(committed.status).toBe(200);
    expect(await committed.json()).toMatchObject({ status: "aborted", receiptId: receipt.receiptId });
    const repeated = await world.commit(receipt.receiptId);
    expect(await repeated.json()).toMatchObject({ status: "aborted" });
    expect(world.store.inspect(taskRef)).toMatchObject({ pending: 0, confirmed: 0 });
    expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    world.close();
  });

  it("keeps a confirmed seat when the receipt commits before revoke", async () => {
    const world = await createWorld();
    const token = await world.issue({ jti: "commit-first" });
    const taskRef = await taskRefOf(await world.register(token));
    expect((await world.chunk(taskRef, token)).status).toBe(204);
    const reserved = await world.reserve(await world.sign(token, reservationJson("kept")));
    expect(reserved.status).toBe(200);
    const receipt = (await reserved.json()) as { receiptId: string; status: string };
    expect(receipt.status).toBe("confirmed");
    const revoked = await world.revoke(taskRef);
    const observed = [revoked.status, reserved.status];
    expect(observed).toEqual([204, 200]);
    expect(world.store.seatRemaining("room-3", "S1")).toBe(3);
    const viewed = (await (await world.read(taskRef)).json()) as { status: string; receipts: Array<{ receiptId: string; status: string }> };
    expect(viewed.status).toBe("revoked");
    expect(viewed.receipts).toContainEqual(expect.objectContaining({ receiptId: receipt.receiptId, status: "confirmed" }));
    world.close();
  });
});
