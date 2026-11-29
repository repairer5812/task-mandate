import { readFileSync } from "node:fs";
import { ONLINE_CONSTRAINT, verifyOnlineRequest } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { CONSTRAINTS, createWorld, ed25519, reservationJson } from "../../../apps/pilot-site/test/fixture.js";

const expected = JSON.parse(readFileSync(new URL("../../../vectors/online-v1/expectations.json", import.meta.url), "utf8")).cases as Record<string, string>;

async function ready() {
  const world = await createWorld();
  const token = await world.issue({ jti: "policy" });
  const created = await world.register(token);
  const taskRef = ((await created.json()) as { taskRef: string }).taskRef;
  expect((await world.chunk(taskRef, token)).status).toBe(204);
  return { world, token, taskRef };
}

describe("online reservation policy", () => {
  it("rejects audience, key, digest, and task mismatches without spending budget", async () => {
    const { world, token, taskRef } = await ready();
    const other = await ed25519();
    const origin = await verifyOnlineRequest(await world.sign(token, reservationJson("origin"), { url: "https://evil.example/pilot/v1/reservations" }), world.config, world.store, world.now());
    const aud = await world.issue({ jti: "other-aud", audience: "https://other.example" });
    const audVerdict = await verifyOnlineRequest(await world.sign(aud, reservationJson("aud")), world.config, world.store, world.now());
    const key = await verifyOnlineRequest(await world.sign(token, reservationJson("key"), { agentKey: other.priv }), world.config, world.store, world.now());
    const signed = await world.sign(token, reservationJson("digest"));
    const tampered = new Request(signed.url, { method: "POST", headers: signed.headers, body: reservationJson("digest-body") });
    const digest = await verifyOnlineRequest(tampered, world.config, world.store, world.now());
    const room = await verifyOnlineRequest(await world.sign(token, reservationJson("room", { facility: "room-9" })), world.config, world.store, world.now());
    const slot = await verifyOnlineRequest(await world.sign(token, reservationJson("slot", { slot: "S9" })), world.config, world.store, world.now());
    const seats = await verifyOnlineRequest(await world.sign(token, reservationJson("seats", { seats: 2 })), world.config, world.store, world.now());
    const constraint = await world.issue({ jti: "constraint", requiredConstraints: [...CONSTRAINTS, "urn:example:not-a-constraint"] });
    const unsupported = await verifyOnlineRequest(await world.sign(constraint, reservationJson("constraint")), world.config, world.store, world.now());
    const bad = await verifyOnlineRequest(await world.sign(token, "{"), world.config, world.store, world.now());
    const checks: Array<[string, { ok: boolean; code?: string }]> = [
      ["aud-mismatch", origin],
      ["mandate-aud-mismatch", audVerdict],
      ["key-mismatch", key],
      ["digest-mismatch", digest],
      ["task-outside", room],
      ["task-outside", slot],
      ["task-outside", seats],
      ["unknown-constraint", unsupported],
      ["bad-json", bad],
    ];
    for (const [name, verdict] of checks) {
      expect(verdict.ok, name).toBe(false);
      if (!verdict.ok) expect(verdict.code, name).toBe(expected[name]);
    }
    expect(ONLINE_CONSTRAINT.budget.length).toBeGreaterThan(0);
    expect(world.store.inspect(taskRef)).toMatchObject({ pending: 0, confirmed: 0 });
    expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    world.close();
  });

  it("reports the key mismatch before a malformed body", async () => {
    const { world, token } = await ready();
    const other = await ed25519();
    const verdict = await verifyOnlineRequest(await world.sign(token, "{", { agentKey: other.priv }), world.config, world.store, world.now());
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe("KEY_MISMATCH");
    world.close();
  });
});
