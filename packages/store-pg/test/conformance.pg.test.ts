import type { OnlineStoreV1 } from "@task-mandate/core";
import { type ConformanceNow, defineOnlineStoreConformance, defineStoreConformance, type OnlineHarness } from "@task-mandate/store-conformance";
import { afterEach, describe } from "vitest";
import { createPgOnlineStore, createPgStore } from "../src/index.js";
import { AUTHORITY, bound, ed25519, ORIGIN, openPair, owner, PG_URL, T0 } from "./pg-harness.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  const batch = closers.splice(0);
  for (const close of batch) await close();
});

let current = Date.parse("2026-01-01T00:00:00Z");
const now = (() => new Date(current)) as ConformanceNow;
now.advance = (ms) => {
  current += ms;
};

describe.skipIf(!PG_URL)("postgres adapters", () => {
  defineStoreConformance(
    "pgStore",
    async () => {
      const pair = await openPair();
      closers.push(pair.end);
      return createPgStore(pair.left, { schema: pair.schema, now });
    },
    {
      now,
      makePair: async () => {
        const pair = await openPair();
        closers.push(pair.end);
        const options = { schema: pair.schema, now };
        return [createPgStore(pair.left, options), createPgStore(pair.right, options)];
      },
    },
  );

  defineOnlineStoreConformance("pgOnlineStore", async (options?: { maxActions?: number }): Promise<OnlineHarness> => {
    const pair = await openPair();
    closers.push(pair.end);
    let seconds = T0 + 100;
    const clock = () => new Date(seconds * 1000);
    const settings = { schema: pair.schema, now: clock, clockSkewSec: 30, auditPrivateKey: ed25519(), origin: ORIGIN, authorityId: AUTHORITY };
    const left = createPgOnlineStore(pair.left, settings);
    const right = createPgOnlineStore(pair.right, settings);
    const maxActions = options?.maxActions ?? 3;
    const actor = owner();
    const taskA = bound("task-a", T0, maxActions);
    const taskB = bound("task-b", T0 + 10, maxActions);
    const registeredA = await left.registerTask({ actor, bound: taskA });
    const registeredB = await left.registerTask({ actor, bound: taskB });
    if (!registeredA.ok || !registeredB.ok) throw new Error("store harness could not register tasks");
    const chunkA = await left.registerChunk({ actor, taskRef: registeredA.value.taskRef, jti: "jti-a", tokenHash: "hash-a", nbf: taskA.tbeg, exp: T0 + 50_000, bound: taskA });
    const chunkB = await left.registerChunk({ actor, taskRef: registeredB.value.taskRef, jti: "jti-b", tokenHash: "hash-b", nbf: taskB.tbeg, exp: T0 + 50_000, bound: taskB });
    if (!chunkA.ok || !chunkB.ok) throw new Error("store harness could not register chunks");
    await left.seedSeats("room-3", "S1", 10);
    const tasks = { A: { bound: taskA, ref: registeredA.value.taskRef, jti: "jti-a", hash: "hash-a" }, B: { bound: taskB, ref: registeredB.value.taskRef, jti: "jti-b", hash: "hash-b" } };
    async function admit(store: OnlineStoreV1, input: { task: "A" | "B"; nonce: string; operationId: string; onePerPerson?: boolean }) {
      const task = tasks[input.task];
      return store.admit({
        bound: task.bound,
        jti: task.jti,
        tokenHash: task.hash,
        nonce: input.nonce,
        nonceTtlSec: 600,
        clockSkewSec: 30,
        facility: "room-3",
        slot: "S1",
        seats: 1,
        operationId: input.operationId,
        contentHash: input.operationId,
        onePerPerson: input.onePerPerson === true,
        personKey: "https://idp.example\u0000owner-sub",
        taskSlotKey: `slot-${input.task}`,
        minSwitchSec: 600,
      });
    }
    return {
      left,
      right,
      admit,
      async inspect(task) {
        const seen = await left.inspect(tasks[task].ref);
        if (!seen) throw new Error("missing task");
        return seen;
      },
      personState: () => left.personState("https://idp.example\u0000owner-sub"),
      advance(sec: number) {
        seconds += sec;
      },
      seats: async () => (await left.seatRemaining("room-3", "S1")) ?? 0,
    };
  });
});
