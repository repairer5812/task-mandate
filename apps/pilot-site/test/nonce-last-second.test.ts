// The pilot nonce must outlive the last second in which the signature check still passes.
import { describe, expect, it } from "vitest";
import { createWorld, reservationJson, taskRefOf } from "./fixture.js";

describe("pilot nonce lifetime", () => {
  it("refuses a replay in the last accepted second of the signature", async () => {
    const world = await createWorld();
    try {
      const start = world.now().getTime();
      const token = await world.issue({ jti: "last-second", durationSec: 3600 });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      const signed = await world.sign(token, reservationJson("op-last-second"));
      const bytes = new Uint8Array(await signed.arrayBuffer());
      const send = () => {
        const copy = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(copy).set(bytes);
        return new Request(signed.url, { method: "POST", headers: new Headers(signed.headers), body: copy });
      };
      expect((await world.app.request(send())).status).toBe(200);
      // Signature: created at start, expires 300 s later, verifier skew 30 s. Half a second into the last second.
      world.setNow(new Date(Math.floor(start / 1000) * 1000 + 330_500));
      const late = await world.app.request(send());
      expect(late.status).toBe(403);
      expect(((await late.json()) as { code: string }).code).toBe("REPLAY");
    } finally {
      world.close();
    }
  });
});
