import { ONLINE_ERROR_VERSION, ONLINE_PROFILE, PROFILE } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { mintTestSession } from "../src/auth/test-auth.js";
import { AUTHORITY, createWorld, IDP, SESSION_SECRET, SITE } from "./fixture.js";

describe("pilot management auth", () => {
  it("lets the owner and the matching issuer revoke once, and hides other rows", async () => {
    const world = await createWorld();
    const token = await world.issue();
    const created = await world.register(token);
    expect(created.status).toBe(201);
    const body = (await created.json()) as { taskRef: string; generation: number };
    const again = await world.register(token);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { taskRef: string }).taskRef).toBe(body.taskRef);
    const owner = { kind: "owner" as const, iss: IDP, sub: world.ownerSub };
    const otherAud = "https://other.example";
    const otherIss = "urn:jwk-thumbprint:sha-256:other-principal";
    const base = await world.store.readTask({ actor: owner, taskRef: body.taskRef });
    if (!base.ok) throw new Error(base.code);
    const neighbors: string[] = [];
    for (const bound of [
      { ...base.value.bound, aud: otherAud, tid: "task-1" },
      { ...base.value.bound, iss: otherIss, principalThumb: "other-principal", tid: "task-1" },
      { ...base.value.bound, authorityId: "other-authority", tid: "task-1" },
    ]) {
      const saved = await world.store.registerTask({ actor: owner, bound });
      expect(saved.ok).toBe(true);
      if (saved.ok) neighbors.push(saved.value.taskRef);
    }
    const missingSession = await world.revoke(body.taskRef, "");
    expect(missingSession.status).toBe(401);
    const agentHeaders = { [PROFILE.header]: token, origin: SITE };
    const agentExisting = await world.app.request(`${SITE}/pilot/v1/tasks/${body.taskRef}/revoke`, { method: "POST", headers: agentHeaders, body: "{}" });
    const agentMissing = await world.app.request(`${SITE}/pilot/v1/tasks/missing-task/revoke`, { method: "POST", headers: agentHeaders, body: "{}" });
    expect(agentExisting.status).toBe(401);
    expect(agentMissing.status).toBe(401);
    expect(await agentExisting.json()).toMatchObject({ version: ONLINE_ERROR_VERSION, code: "AUTH_REQUIRED" });
    expect(await agentMissing.json()).toMatchObject({ version: ONLINE_ERROR_VERSION, code: "AUTH_REQUIRED" });
    const stranger = await mintTestSession(SESSION_SECRET, { kind: "owner", iss: IDP, sub: "other-person" });
    const wrongIssuer = await mintTestSession(SESSION_SECRET, { kind: "issuer", iss: IDP, aud: otherAud });
    const hidden = await world.revoke(body.taskRef, stranger);
    const absent = await world.revoke("does-not-exist", world.session);
    const wrong = await world.revoke(body.taskRef, wrongIssuer);
    expect(hidden.status).toBe(404);
    expect(absent.status).toBe(404);
    expect(wrong.status).toBe(404);
    const hiddenBody = (await hidden.json()) as { code: string; request_id: string; version: number };
    const absentBody = (await absent.json()) as { code: string; request_id: string; version: number };
    expect(hiddenBody.code).toBe(absentBody.code);
    expect(hiddenBody.version).toBe(ONLINE_ERROR_VERSION);
    expect(hiddenBody.request_id).not.toBe("");
    expect(absentBody.request_id).not.toBe("");
    const first = await world.revoke(body.taskRef, world.issuerSession);
    const second = await world.revoke(body.taskRef);
    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(await first.text()).toBe("");
    const viewed = await world.read(body.taskRef);
    expect(viewed.status).toBe(200);
    expect(await viewed.json()).toMatchObject({ status: "revoked", generation: 2 });
    for (const ref of neighbors) expect(world.store.inspect(ref)).toMatchObject({ status: "active", generation: 1 });
    const discovery = await world.app.request(`${SITE}${ONLINE_PROFILE.discovery}`);
    expect(await discovery.json()).toMatchObject({ schema_version: 1, origin: SITE, authority_id: AUTHORITY });
    const page = await world.app.request(`${SITE}/pilot`);
    const html = await page.text();
    for (const label of ["갱신 중지", "철회 확정", "예약 확정", "결과 확인 필요"]) expect(html).toContain(label);
    expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    world.close();
  });
});
