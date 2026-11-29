import { describe, expect, it } from "vitest";
import { admitDirect, createWorld, HANDLER_SECRET, reservationJson, taskRefOf } from "./fixture.js";

describe("reservation retry", () => {
  it("returns the same receipt for the same operation and does not spend again at the limit", async () => {
    const world = await createWorld({ maxActions: 1, seats: 4 });
    const token = await world.issue({ jti: "retry" });
    const taskRef = await taskRefOf(await world.register(token));
    expect((await world.chunk(taskRef, token)).status).toBe(204);
    const first = await world.reserve(await world.sign(token, reservationJson("op-1")));
    expect(first.status).toBe(200);
    const receipt = (await first.json()) as { receiptId: string; status: string };
    expect(receipt.status).toBe("confirmed");
    const lost = await world.reserve(await world.sign(token, reservationJson("op-1")));
    expect(lost.status).toBe(200);
    expect(await lost.json()).toMatchObject({ receiptId: receipt.receiptId, status: "confirmed" });
    const extra = await world.reserve(await world.sign(token, reservationJson("op-2")));
    expect(extra.status).toBe(403);
    expect(await extra.json()).toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(world.store.inspect(taskRef)).toMatchObject({ pending: 0, confirmed: 1 });
    expect(world.store.seatRemaining("room-3", "S1")).toBe(3);
    world.close();
  });

  it("conflicts when the same operation id is reused with different content", async () => {
    const world = await createWorld();
    const token = await world.issue({ jti: "conflict" });
    const taskRef = await taskRefOf(await world.register(token));
    expect((await world.chunk(taskRef, token)).status).toBe(204);
    const first = await admitDirect(world, token, "op-same", "hash-a");
    expect(first.ok).toBe(true);
    const second = await admitDirect(world, token, "op-same", "hash-b");
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(second.httpStatus).toBe(409);
    expect(world.store.inspect(taskRef)).toMatchObject({ pending: 1, confirmed: 0 });
    expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    world.close();
  });

  it("keeps an unknown result until the receipt is released, and releases it once", async () => {
    const world = await createWorld();
    const token = await world.issue({ jti: "unknown" });
    const other = await world.issue({ jti: "other-task", taskId: "task-2" });
    const taskRef = await taskRefOf(await world.register(token));
    const otherRef = await taskRefOf(await world.register(other));
    expect((await world.chunk(taskRef, token)).status).toBe(204);
    expect((await world.chunk(otherRef, other)).status).toBe(204);
    const pending = await world.reserve(await world.sign(token, reservationJson("held")), new Headers({ "x-pilot-defer": HANDLER_SECRET }));
    const held = (await pending.json()) as { receiptId: string };
    const unrelated = await admitDirect(world, other, "other-op", "other-hash");
    expect(unrelated.ok).toBe(true);
    expect(world.store.inspect(taskRef)).toMatchObject({ pending: 1, confirmed: 0 });
    expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    const released = await world.store.releaseReservation({ receiptId: held.receiptId });
    expect(released.ok && released.value.status).toBe("aborted");
    const again = await world.store.releaseReservation({ receiptId: held.receiptId });
    expect(again.ok && again.value.status).toBe("aborted");
    expect(world.store.inspect(taskRef)).toMatchObject({ pending: 0, confirmed: 0 });
    expect(world.store.inspect(otherRef)).toMatchObject({ pending: 1, confirmed: 0 });
    world.close();
  });

  it("confirms only one of two tasks that race for the last seat", async () => {
    const world = await createWorld({ seats: 1 });
    const leftToken = await world.issue({ jti: "seat-a", taskId: "task-a" });
    const rightToken = await world.issue({ jti: "seat-b", taskId: "task-b" });
    const leftRef = await taskRefOf(await world.register(leftToken));
    const rightRef = await taskRefOf(await world.register(rightToken));
    expect((await world.chunk(leftRef, leftToken)).status).toBe(204);
    expect((await world.chunk(rightRef, rightToken)).status).toBe(204);
    const left = await world.reserve(await world.sign(leftToken, reservationJson("seat-a")), new Headers({ "x-pilot-defer": HANDLER_SECRET }));
    const right = await world.reserve(await world.sign(rightToken, reservationJson("seat-b")), new Headers({ "x-pilot-defer": HANDLER_SECRET }));
    const leftId = ((await left.json()) as { receiptId: string }).receiptId;
    const rightId = ((await right.json()) as { receiptId: string }).receiptId;
    const first = await world.commit(leftId);
    const second = await world.commit(rightId);
    const outcomes = [(await first.json()) as { status: string }, (await second.json()) as { status: string }];
    expect(outcomes.map((item) => item.status).sort()).toEqual(["aborted", "confirmed"]);
    expect(world.store.seatRemaining("room-3", "S1")).toBe(0);
    const confirmedId = outcomes[0]?.status === "confirmed" ? leftId : rightId;
    const repeated = await world.commit(confirmedId);
    expect(await repeated.json()).toMatchObject({ status: "confirmed" });
    expect(world.store.seatRemaining("room-3", "S1")).toBe(0);
    const released = await world.store.releaseReservation({ receiptId: confirmedId });
    expect(released.ok && released.value.status).toBe("confirmed");
    expect(world.store.seatRemaining("room-3", "S1")).toBe(0);
    world.close();
  });
});
