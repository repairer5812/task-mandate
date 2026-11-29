import { taskMandateOnline } from "@task-mandate/hono";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createWorld, reservationJson, taskRefOf } from "./fixture.js";

describe("online middleware", () => {
  it("does not release a receipt when the handler fails", async () => {
    const world = await createWorld();
    const token = await world.issue({ jti: "middleware" });
    const taskRef = await taskRefOf(await world.register(token));
    expect((await world.chunk(taskRef, token)).status).toBe(204);
    const app = new Hono();
    app.use("*", taskMandateOnline({ ...world.config, store: world.store, now: world.now }));
    app.post("/pilot/v1/reservations", () => {
      throw new Error("handler failed after admit");
    });
    const response = await app.request(await world.sign(token, reservationJson("handler")));
    expect(response.status).toBe(500);
    expect(world.store.inspect(taskRef)).toMatchObject({ pending: 1, confirmed: 0 });
    expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    world.close();
  });
});
