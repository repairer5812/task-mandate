import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ONLINE_CONSTRAINT, ONLINE_TASK, type OnlineBound, type OnlineStoreV1 } from "@task-mandate/core";
import { defineOnlineStoreConformance, type OnlineHarness } from "@task-mandate/store-conformance";
import { openPilotStore, type PilotStore } from "../src/store/online-store.js";

const ORIGIN = "https://pilot.example";
const T0 = 1_800_000_000;
const CONSTRAINTS = [ONLINE_CONSTRAINT.state, ONLINE_CONSTRAINT.schema, ONLINE_CONSTRAINT.budget];

function bound(tid: string, tbeg: number, maxActions: number): OnlineBound {
  return {
    authorityId: "auth-pilot",
    aud: ORIGIN,
    iss: "urn:jwk-thumbprint:sha-256:principal-test",
    sub: "subject-1",
    tid,
    agentKeyId: "agent-key",
    principalThumb: "principal-test",
    taskType: ONLINE_TASK.reserve,
    resource: "room-3",
    params: { slot: "S1", seats: 1 },
    maxActions,
    tbeg,
    tend: T0 + 100_000,
    ownerIss: "https://idp.example",
    ownerSub: "owner-sub",
    constraints: CONSTRAINTS,
  };
}

defineOnlineStoreConformance("pilot sqlite", async (options?: { maxActions?: number }): Promise<OnlineHarness> => {
  const filename = join(mkdtempSync(join(tmpdir(), "pilot-store-")), "state.sqlite");
  let now = T0 + 100;
  const clock = () => new Date(now * 1000);
  // Two handles on one database share one audit key, as processes of one site do. A second key would retire the first.
  const auditKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }) as JsonWebKey;
  const left = openPilotStore(filename, { now: clock, clockSkewSec: 30, auditKey });
  const right = openPilotStore(filename, { now: clock, clockSkewSec: 30, auditKey });
  const maxActions = options?.maxActions ?? 3;
  const owner = { kind: "owner" as const, iss: "https://idp.example", sub: "owner-sub" };
  const taskA = bound("task-a", T0, maxActions);
  const taskB = bound("task-b", T0 + 10, maxActions);
  const registeredA = await left.registerTask({ actor: owner, bound: taskA });
  const registeredB = await left.registerTask({ actor: owner, bound: taskB });
  if (!registeredA.ok || !registeredB.ok) throw new Error("store harness could not register tasks");
  const chunkA = await left.registerChunk({ actor: owner, taskRef: registeredA.value.taskRef, jti: "jti-a", tokenHash: "hash-a", nbf: taskA.tbeg, exp: T0 + 50_000, bound: taskA });
  const chunkB = await left.registerChunk({ actor: owner, taskRef: registeredB.value.taskRef, jti: "jti-b", tokenHash: "hash-b", nbf: taskB.tbeg, exp: T0 + 50_000, bound: taskB });
  if (!chunkA.ok || !chunkB.ok) throw new Error("store harness could not register chunks");
  left.seedSeats("room-3", "S1", 10);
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
      const seen = (left as PilotStore).inspect(tasks[task].ref);
      if (!seen) throw new Error("missing task");
      return { pending: seen.pending, confirmed: seen.confirmed, generation: seen.generation, status: seen.status };
    },
    personState: async () => (left as PilotStore).personState("https://idp.example\u0000owner-sub"),
    advance(sec: number) {
      now += sec;
    },
    seats: async () => (left as PilotStore).seatRemaining("room-3", "S1") ?? 0,
  };
});
