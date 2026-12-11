// The pilot profile reads claims from the issuer JWT only, like v0. Disclosures or a key-binding JWT are refused.
import { describe, expect, it } from "vitest";
import { CONSTRAINTS, createWorld } from "../../../apps/pilot-site/test/fixture.js";
import { openOnlineMandate } from "../src/index.js";

const disclosure = Buffer.from(JSON.stringify(["c2FsdA", "limits", { maxActions: 1 }])).toString("base64url");

describe("pilot mandates with selective disclosure material", () => {
  it("opens the plain token and refuses one with a disclosure or a key-binding JWT", async () => {
    const world = await createWorld();
    try {
      const token = (await world.issue({})).trim();
      expect((await openOnlineMandate(token, [...CONSTRAINTS])).ok).toBe(true);
      const jwt = token.endsWith("~") ? token.slice(0, -1) : token;
      for (const changed of [`${jwt}~${disclosure}~`, `${jwt}~eyJhbGciOiJFZERTQSJ9.e30.c2ln`]) {
        const opened = await openOnlineMandate(changed, [...CONSTRAINTS]);
        expect(opened.ok ? "ok" : opened.code).toBe("MANDATE_MALFORMED");
      }
    } finally {
      world.close();
    }
  });
});
