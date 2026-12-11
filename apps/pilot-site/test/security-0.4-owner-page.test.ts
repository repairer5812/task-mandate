// Regression tests for the 2026-12-11 pilot review: the owner page shows "감사 증명 확인됨" only when the signed audit entries agree with what it paints.
// docs/features/0.4.0-security.md condition 22. In 0.3.0 the label covered the audit entries alone, and the state came from unsigned fields.
import { describe, expect, it } from "vitest";
import { createWorld, reservationJson, taskRefOf, type World } from "./fixture.js";
import { ownerLookup, type Tamper } from "./security-0.4-helpers.js";

const VERIFIED = "감사 증명 확인됨";

interface Scene {
  world: World;
  taskRef: string;
  otherRef: string;
}

/** Task A is active with one confirmed reservation. Task B of the same owner is revoked. */
async function scene(): Promise<Scene> {
  const world = await createWorld({ maxActions: 3 });
  const token = await world.issue({ jti: "page", taskId: "page-task" });
  const taskRef = await taskRefOf(await world.register(token));
  expect((await world.chunk(taskRef, token)).status).toBe(204);
  expect((await world.reserve(await world.sign(token, reservationJson("page-op")))).status).toBe(200);
  const otherRef = await taskRefOf(await world.register(await world.issue({ jti: "page-b", taskId: "page-other" })));
  expect((await world.revoke(otherRef)).status).toBe(204);
  return { world, taskRef, otherRef };
}

describe("owner page audit label (condition 22)", () => {
  it("keeps the verified label for an untouched response, before and after a real revoke", async () => {
    const { world, taskRef } = await scene();
    try {
      const active = await ownerLookup(world, taskRef);
      expect(active.live).toBe("예약 확정 1건");
      expect(active.audit.startsWith(VERIFIED)).toBe(true);
      expect((await world.revoke(taskRef)).status).toBe(204);
      const revoked = await ownerLookup(world, taskRef);
      expect(revoked.live).toBe("철회 확정. 예약 확정 1건");
      expect(revoked.audit.startsWith(VERIFIED)).toBe(true);
    } finally {
      world.close();
    }
  });

  const tampers: Array<[string, (scene: Scene) => Tamper]> = [
    ["the status says revoked and no task.revoked entry is signed", () => (body) => ({ ...body, status: "revoked", revokedAt: 1 })],
    ["a confirmed receipt is missing from receipts and is still in the signed entries", () => (body) => ({ ...body, receipts: [] })],
    ["receipts carry a confirmed reservation that no signed entry names", () => (body) => ({ ...body, receipts: [...(body.receipts as unknown[]), { receiptId: "made-up", operationId: "made-up", status: "confirmed", facility: "room-3", slot: "S1", seats: 1 }] })],
    ["the audit list and proofs are empty", () => (body) => ({ ...body, audit: [], proofs: [] })],
    ["the response is the whole bundle of another task", (current) => async () => (await (await current.world.read(current.otherRef)).json()) as Record<string, unknown>],
  ];

  it.each(tampers)("shows a mismatch when %s", async (_name, build) => {
    const current = await scene();
    try {
      const screen = await ownerLookup(current.world, current.taskRef, build(current));
      expect(screen.audit).not.toBe("");
      expect(screen.audit.startsWith(VERIFIED)).toBe(false);
      expect(screen.audit).toContain("불일치");
    } finally {
      current.world.close();
    }
  });

  it("shows a mismatch when the page origin is not the signed origin", async () => {
    const { world, taskRef } = await scene();
    try {
      const screen = await ownerLookup(world, taskRef, (body) => body, "https://evil.example");
      expect(screen.audit).not.toBe("");
      expect(screen.audit.startsWith(VERIFIED)).toBe(false);
      expect(screen.audit).toContain("불일치");
    } finally {
      world.close();
    }
  });
});
