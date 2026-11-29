import { describe, expect, it } from "vitest";
import { openPilotStore } from "../src/store/online-store.js";
import { admitDirect, createWorld, ed25519, IDP, NOW, reservationJson, taskRefOf } from "./fixture.js";

describe("renewal versus revoke", () => {
  it("rejects a chunk registered after revoke, and a delivered chunk used after revoke", async () => {
    const world = await createWorld();
    const token = await world.issue({ jti: "live" });
    const taskRef = await taskRefOf(await world.register(token));
    expect((await world.chunk(taskRef, token)).status).toBe(204);
    expect((await world.revoke(taskRef)).status).toBe(204);
    const renewed = await world.issue({ jti: "renewed", durationSec: 1200 });
    const denied = await world.chunk(taskRef, renewed);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "TASK_REVOKED" });
    const used = await world.reserve(await world.sign(token, reservationJson("delivered")));
    expect(used.status).toBe(403);
    expect(await used.json()).toMatchObject({ code: "TASK_REVOKED" });
    expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    world.close();
  });

  it("rejects a renewal that changes the fixed bound, and an unregistered or altered chunk", async () => {
    const world = await createWorld();
    const token = await world.issue({ jti: "fixed" });
    const taskRef = await taskRefOf(await world.register(token));
    expect((await world.chunk(taskRef, token)).status).toBe(204);
    const otherAgent = await ed25519();
    const cases = [
      await world.issue({ jti: "limit", limits: { maxActions: 9 } }),
      await world.issue({ jti: "end", taskEnd: new Date(NOW.getTime() + 2 * 86_400_000) }),
      await world.issue({ jti: "params", task: { type: "urn:example:workforce:reserve:v1", resource: "room-3", params: { slot: "S2", seats: 1 } } }),
      await world.issue({ jti: "agent", agentPublicKey: otherAgent.pub }),
    ];
    for (const mandate of cases) {
      const response = await world.chunk(taskRef, mandate);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "TASK_NOT_ALLOWED" });
    }
    const unseen = await world.issue({ jti: "unseen" });
    const missing = await world.reserve(await world.sign(unseen, reservationJson("unseen")));
    expect(missing.status).toBe(403);
    expect(await missing.json()).toMatchObject({ code: "CHUNK_UNREGISTERED" });
    const altered = await world.issue({ jti: "fixed", durationSec: 1800 });
    const clash = await world.chunk(taskRef, altered);
    expect(clash.status).toBe(403);
    expect(await clash.json()).toMatchObject({ code: "CHUNK_UNREGISTERED" });
    expect(world.store.inspect(taskRef)).toMatchObject({ pending: 0, confirmed: 0 });
    world.close();
  });

  it("still rejects the revoked task after chunk expiry, restart, and cleanup", async () => {
    const world = await createWorld();
    const token = await world.issue({ jti: "expire" });
    const taskRef = await taskRefOf(await world.register(token));
    expect((await world.chunk(taskRef, token)).status).toBe(204);
    expect((await world.revoke(taskRef)).status).toBe(204);
    const owner = { kind: "owner" as const, iss: IDP, sub: world.ownerSub };
    const viewed = await world.store.readTask({ actor: owner, taskRef });
    if (!viewed.ok) throw new Error(viewed.code);
    world.setNow(new Date(NOW.getTime() + 90_000_000));
    world.store.cleanup(30);
    const late = await admitDirect(world, token, "late");
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.code).toBe("TASK_REVOKED");
    const filename = world.filename;
    const bound = viewed.value.bound;
    world.close();
    const restored = openPilotStore(filename, { now: () => new Date(NOW.getTime() + 90_000_000), clockSkewSec: 30, auditKey: world.auditKey.priv });
    const registered = await restored.registerTask({ actor: owner, bound });
    expect(registered.ok).toBe(false);
    if (!registered.ok) expect(registered.code).toBe("TASK_REVOKED");
    const chunk = await restored.registerChunk({ actor: owner, taskRef, jti: "expire", tokenHash: "hash", nbf: bound.tbeg, exp: bound.tbeg + 60, bound });
    expect(chunk.ok).toBe(false);
    if (!chunk.ok) expect(chunk.code).toBe("TASK_REVOKED");
    expect(restored.seatRemaining("room-3", "S1")).toBe(4);
    restored.close();
  });
});
