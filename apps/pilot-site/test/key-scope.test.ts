// Key state is global. An issuer must not switch off a key that another issuer's task also uses.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ONLINE_CONSTRAINT, ONLINE_TASK, type OnlineBound, onlineKeyIds } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { openPilotStore } from "../src/store/online-store.js";

const ORIGIN = "https://pilot.example";
const T0 = 1_800_000_000;

function bound(tid: string, ownerIss: string): OnlineBound {
  return {
    authorityId: "auth-pilot",
    aud: ORIGIN,
    iss: "urn:jwk-thumbprint:sha-256:principal-test",
    sub: "subject-1",
    tid,
    agentKeyId: "shared-agent-key",
    principalThumb: "principal-test",
    taskType: ONLINE_TASK.reserve,
    resource: "room-3",
    params: { slot: "S1", seats: 1 },
    maxActions: 3,
    tbeg: T0,
    tend: T0 + 100_000,
    ownerIss,
    ownerSub: "owner-sub",
    constraints: [ONLINE_CONSTRAINT.state, ONLINE_CONSTRAINT.schema, ONLINE_CONSTRAINT.budget],
  };
}

describe("issuer-scoped key deactivation", () => {
  it("refuses when another issuer's task uses the key, and allows it when only the caller's tasks do", async () => {
    const filename = join(mkdtempSync(join(tmpdir(), "pilot-key-scope-")), "state.sqlite");
    const store = openPilotStore(filename, { now: () => new Date((T0 + 100) * 1000), clockSkewSec: 30, allowEphemeralAuditKey: true });
    try {
      const a = bound("task-a", "https://idp-a.example");
      const b = bound("task-b", "https://idp-b.example");
      expect((await store.registerTask({ actor: { kind: "owner", iss: a.ownerIss, sub: a.ownerSub }, bound: a })).ok).toBe(true);
      const agentKey = onlineKeyIds({ principalThumb: a.principalThumb, agentKeyId: a.agentKeyId, ownerIss: a.ownerIss, ownerSub: a.ownerSub }).agent;
      expect(store.deactivateKeyForIssuer("https://idp-a.example", agentKey)).toBe(true);
      store.setKeyActive(agentKey, true);
      expect((await store.registerTask({ actor: { kind: "owner", iss: b.ownerIss, sub: b.ownerSub }, bound: b })).ok).toBe(true);
      expect(store.deactivateKeyForIssuer("https://idp-a.example", agentKey)).toBe(false);
      expect(store.deactivateKeyForIssuer("https://idp-b.example", agentKey)).toBe(false);
    } finally {
      store.close();
    }
  });
});
