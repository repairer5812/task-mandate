// Two stores on one database. When one opens with a new audit key, the other must stop signing with the old one.

import { describe, expect, it } from "vitest";
import { openPilotStore } from "../src/store/online-store.js";
import { AUTHORITY, createWorld, ed25519, SITE } from "./fixture.js";

describe("audit key rotation by another store on the same database", () => {
  it("refuses new audit leaves signed by the retired key", async () => {
    const world = await createWorld();
    try {
      const first = await world.register(await world.issue({ jti: "before-rotation", taskId: "before" }));
      expect(first.status).toBe(201);
      const newKey = await ed25519();
      const rotated = openPilotStore(world.filename, { now: () => new Date(), clockSkewSec: 30, auditKey: newKey.priv, origin: SITE, authorityId: AUTHORITY });
      try {
        const later = await world.register(await world.issue({ jti: "after-rotation", taskId: "after" }));
        expect(later.status).toBe(503);
        const head = await world.app.request(`${SITE}/pilot/v1/audit/head`);
        expect(head.status).toBe(503);
        expect(await later.json()).toMatchObject({ version: 1, code: "STATUS_UNAVAILABLE" });
      } finally {
        rotated.close();
      }
    } finally {
      world.close();
    }
  });

  it("refuses to open again with a retired key, so the rotation point cannot be erased", async () => {
    const world = await createWorld();
    try {
      const newKey = await ed25519();
      const rotated = openPilotStore(world.filename, { now: () => new Date(), clockSkewSec: 30, auditKey: newKey.priv, origin: SITE, authorityId: AUTHORITY });
      rotated.close();
      expect(() => openPilotStore(world.filename, { now: () => new Date(), clockSkewSec: 30, auditKey: world.auditKey.priv, origin: SITE, authorityId: AUTHORITY })).toThrow(/retired/);
    } finally {
      world.close();
    }
  });
});
