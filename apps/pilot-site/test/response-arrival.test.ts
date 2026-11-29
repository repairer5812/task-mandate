import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { createWorld, reservationJson, SITE, taskRefOf } from "./fixture.js";

interface Held {
  status: number;
  deliver(): void;
}

function bodyCopy(bytes: Buffer): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/** Serves the app on loopback and holds each response until the test releases it. The store commit has already finished. */
function holdServer(fetchApp: (request: Request) => Response | Promise<Response>): { server: Server; nextHeld(): Promise<Held>; releaseAll(): void } {
  const queued: Held[] = [];
  const waiting: Array<(held: Held) => void> = [];
  const releases: Array<() => void> = [];
  function push(held: Held): void {
    const waiter = waiting.shift();
    if (waiter) waiter(held);
    else queued.push(held);
  }
  const server = createServer((req, res) => {
    void serve(req, res);
  });

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (key === "host" || key === "content-length" || key === "connection" || key === "transfer-encoding") continue;
      if (typeof value === "string") headers.set(key, value);
      else if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    }
    const method = req.method ?? "GET";
    const raw = Buffer.concat(chunks);
    const request = new Request(new URL(req.url ?? "/", SITE), { method, headers, body: method === "GET" || method === "HEAD" ? undefined : bodyCopy(raw) });
    const response = await fetchApp(request);
    const bytes = Buffer.from(await response.arrayBuffer());
    await new Promise<void>((resolve) => {
      releases.push(resolve);
      push({ status: response.status, deliver: resolve });
    });
    const out: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      out[key] = value;
    });
    if (!res.writableEnded) {
      res.writeHead(response.status, out);
      res.end(bytes);
    }
  }

  return {
    server,
    nextHeld: () => {
      const existing = queued.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => waiting.push(resolve));
    },
    releaseAll() {
      for (const release of releases) release();
    },
  };
}

async function posted(port: number, path: string, source: Request): Promise<Response> {
  const body = await source.arrayBuffer();
  const headers = new Headers(source.headers);
  headers.delete("host");
  headers.delete("content-length");
  return fetch(`http://127.0.0.1:${port}${path}`, { method: source.method, headers, body });
}

describe("response arrival", () => {
  it("shows the later revoke response first while the earlier seat commit stays confirmed", async () => {
    const world = await createWorld();
    const proxy = holdServer((request) => world.app.fetch(request));
    const seen: string[] = [];
    try {
      const token = await world.issue({ jti: "arrive-seat" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      await new Promise<void>((resolve) => proxy.server.listen(0, "127.0.0.1", resolve));
      const address = proxy.server.address();
      if (!address || typeof address === "string") throw new Error("proxy did not bind");
      const reserve = posted(address.port, "/pilot/v1/reservations", await world.sign(token, reservationJson("arrive-seat"))).then((response) => {
        seen.push("reserve");
        return response;
      });
      const heldReserve = await proxy.nextHeld();
      expect(heldReserve.status).toBe(200);
      expect(seen).toEqual([]);
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "active", pending: 0, confirmed: 1 });
      expect(world.store.seatRemaining("room-3", "S1")).toBe(3);

      const revoke = posted(address.port, `/pilot/v1/tasks/${taskRef}/revoke`, new Request(`${SITE}/pilot/v1/tasks/${taskRef}/revoke`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE }, body: "{}" })).then((response) => {
        seen.push("revoke");
        return response;
      });
      const heldRevoke = await proxy.nextHeld();
      expect(heldRevoke.status).toBe(204);
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "revoked", generation: 2, confirmed: 1 });
      heldRevoke.deliver();
      expect((await revoke).status).toBe(204);
      expect(seen).toEqual(["revoke"]);
      heldReserve.deliver();
      expect((await reserve).status).toBe(200);
      expect(seen).toEqual(["revoke", "reserve"]);
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "revoked", generation: 2, pending: 0, confirmed: 1 });
      expect(world.store.seatRemaining("room-3", "S1")).toBe(3);
    } finally {
      proxy.releaseAll();
      proxy.server.closeAllConnections();
      await new Promise<void>((resolve) => proxy.server.close(() => resolve()));
      world.close();
    }
  });

  it("shows the later refusal first when revoke committed before admit", async () => {
    const world = await createWorld();
    const proxy = holdServer((request) => world.app.fetch(request));
    const seen: string[] = [];
    try {
      const token = await world.issue({ jti: "arrive-revoke" });
      const taskRef = await taskRefOf(await world.register(token));
      expect((await world.chunk(taskRef, token)).status).toBe(204);
      await new Promise<void>((resolve) => proxy.server.listen(0, "127.0.0.1", resolve));
      const address = proxy.server.address();
      if (!address || typeof address === "string") throw new Error("proxy did not bind");
      const revoke = posted(address.port, `/pilot/v1/tasks/${taskRef}/revoke`, new Request(`${SITE}/pilot/v1/tasks/${taskRef}/revoke`, { method: "POST", headers: { authorization: `Bearer ${world.session}`, origin: SITE }, body: "{}" })).then((response) => {
        seen.push("revoke");
        return response;
      });
      const heldRevoke = await proxy.nextHeld();
      expect(heldRevoke.status).toBe(204);
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "revoked", generation: 2, pending: 0, confirmed: 0 });

      const reserve = posted(address.port, "/pilot/v1/reservations", await world.sign(token, reservationJson("after-revoke"))).then(async (response) => {
        seen.push("reserve");
        return { status: response.status, body: (await response.json()) as { code?: string } };
      });
      const heldReserve = await proxy.nextHeld();
      expect(heldReserve.status).toBe(403);
      heldReserve.deliver();
      const denied = await reserve;
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe("TASK_REVOKED");
      expect(seen).toEqual(["reserve"]);
      heldRevoke.deliver();
      expect((await revoke).status).toBe(204);
      expect(seen).toEqual(["reserve", "revoke"]);
      expect(world.store.inspect(taskRef)).toMatchObject({ status: "revoked", generation: 2, pending: 0, confirmed: 0 });
      expect(world.store.seatRemaining("room-3", "S1")).toBe(4);
    } finally {
      proxy.releaseAll();
      proxy.server.closeAllConnections();
      await new Promise<void>((resolve) => proxy.server.close(() => resolve()));
      world.close();
    }
  });
});
