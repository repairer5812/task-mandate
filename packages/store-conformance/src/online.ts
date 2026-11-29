import type { OnlineResult, OnlineStoreV1 } from "@task-mandate/core";
import { describe, expect, it } from "vitest";

export interface OnlineInspect {
  pending: number;
  confirmed: number;
  generation: number;
  status: string;
}

/** Two handles on one persistent backend. A pair of `memoryStore()` values is not a valid harness. */
export interface OnlineHarness {
  left: OnlineStoreV1;
  right: OnlineStoreV1;
  admit(store: OnlineStoreV1, input: { task: "A" | "B"; nonce: string; operationId: string; onePerPerson?: boolean }): Promise<OnlineResult<unknown>>;
  inspect(task: "A" | "B"): Promise<OnlineInspect>;
  personState(): Promise<string | undefined>;
  advance(sec: number): void;
  seats(): Promise<number>;
}

/** Budget, nonce, and person-slot races for one shared pilot store. */
export function defineOnlineStoreConformance(name: string, makeHarness: (options?: { maxActions?: number }) => Promise<OnlineHarness>): void {
  describe(`online store contract: ${name}`, () => {
    it("reserves exactly 3 of 20 distinct requests across two handles", async () => {
      const harness = await makeHarness();
      const calls = Array.from({ length: 20 }, (_, index) => {
        const store = index % 2 === 0 ? harness.left : harness.right;
        return harness.admit(store, { task: "A", nonce: `n-${index}`, operationId: `op-${index}` });
      });
      const results = await Promise.all(calls);
      expect(results.filter((result) => result.ok)).toHaveLength(3);
      const seen = await harness.inspect("A");
      expect(seen.pending + seen.confirmed).toBe(3);
      expect(await harness.seats()).toBeGreaterThanOrEqual(3);
    });

    it("accepts one of two concurrent presentations of the same nonce", async () => {
      const harness = await makeHarness();
      const [first, second] = await Promise.all([harness.admit(harness.left, { task: "A", nonce: "same-nonce", operationId: "op-a" }), harness.admit(harness.right, { task: "A", nonce: "same-nonce", operationId: "op-b" })]);
      const accepted = [first, second].filter((result) => result.ok);
      expect(accepted).toHaveLength(1);
      const denied = [first, second].find((result) => !result.ok);
      expect(denied && !denied.ok && denied.code).toBe("REPLAY");
    });

    it("gives the first person slot to one of two concurrent tasks", async () => {
      const harness = await makeHarness();
      const results = await Promise.all([harness.admit(harness.left, { task: "A", nonce: "slot-a", operationId: "slot-op-a", onePerPerson: true }), harness.admit(harness.right, { task: "B", nonce: "slot-b", operationId: "slot-op-b", onePerPerson: true })]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok && result.code === "SUPERSEDED")).toHaveLength(1);
      expect(await harness.personState()).toBeTruthy();
    });

    it("does not change the person slot when the action limit rejects", async () => {
      const harness = await makeHarness({ maxActions: 1 });
      const first = await harness.admit(harness.left, { task: "A", nonce: "lim-1", operationId: "lim-op-1", onePerPerson: true });
      expect(first.ok).toBe(true);
      const before = await harness.personState();
      const results = await Promise.all(Array.from({ length: 5 }, (_, index) => harness.admit(index % 2 === 0 ? harness.left : harness.right, { task: "A", nonce: `lim-x-${index}`, operationId: `lim-x-${index}`, onePerPerson: true })));
      expect(results.every((result) => !result.ok && result.code === "LIMIT_EXCEEDED")).toBe(true);
      expect(await harness.personState()).toBe(before);
    });

    it("keeps a displaced pair superseded until its own expiry", async () => {
      const harness = await makeHarness();
      expect((await harness.admit(harness.left, { task: "A", nonce: "disp-a", operationId: "disp-op-a", onePerPerson: true })).ok).toBe(true);
      harness.advance(601);
      expect((await harness.admit(harness.right, { task: "B", nonce: "disp-b", operationId: "disp-op-b", onePerPerson: true })).ok).toBe(true);
      const again = await harness.admit(harness.left, { task: "A", nonce: "disp-a2", operationId: "disp-op-a2", onePerPerson: true });
      expect(again.ok).toBe(false);
      if (!again.ok) expect(again.code).toBe("SUPERSEDED");
    });
  });
}
