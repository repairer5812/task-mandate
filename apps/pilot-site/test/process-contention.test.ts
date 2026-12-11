import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createWorld, HANDLER_SECRET, reservationJson, taskRefOf } from "./fixture.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const script = fileURLToPath(new URL("./sqlite-contend.ts", import.meta.url));

interface ChildHandle {
  pid: number | undefined;
  exited: Promise<{ code: number; stderr: string; lines: string[] }>;
  kill(): void;
}

function startChild(args: string[], stdin: "ignore" | "pipe", auditKey?: JsonWebKey): ChildHandle {
  const env = auditKey ? { ...process.env, TM_TEST_AUDIT_KEY: JSON.stringify(auditKey) } : process.env;
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", script, ...args], { cwd: root, env, stdio: [stdin, "pipe", "pipe"] });
  const lines: string[] = [];
  let buffer = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      lines.push(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
    }
  });
  const exited = new Promise<{ code: number; stderr: string; lines: string[] }>((resolve) => {
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      if (buffer.length > 0) lines.push(buffer);
      resolve({ code: code ?? 1, stderr, lines: [...lines] });
    });
  });
  return {
    pid: child.pid,
    exited,
    kill() {
      child.kill();
    },
  };
}

async function waitForFile(path: string): Promise<void> {
  const start = Date.now();
  while (!existsSync(path)) {
    if (Date.now() - start > 8_000) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("separate process sqlite", () => {
  it("blocks a second process on the same file until the first transaction commits", async () => {
    const world = await createWorld();
    const children: ChildHandle[] = [];
    try {
      world.store.seedSeats("room-3", "S1", 5);
      const hold = startChild(["hold", world.filename], "ignore");
      children.push(hold);
      await waitForFile(`${world.filename}.holding`);
      const holdPid = readFileSync(`${world.filename}.holding`, "utf8").trim();
      expect(holdPid).not.toBe(String(process.pid));
      const decrement = startChild(["decrement", world.filename], "ignore");
      children.push(decrement);
      await waitForFile(`${world.filename}.ready`);
      const decrementPid = readFileSync(`${world.filename}.ready`, "utf8").trim();
      expect(decrementPid).not.toBe(holdPid);
      expect(decrementPid).not.toBe(String(process.pid));
      await new Promise((resolve) => setTimeout(resolve, 600));
      writeFileSync(`${world.filename}.release`, "go");
      await waitForFile(`${world.filename}.waited`);
      const waited = Number(readFileSync(`${world.filename}.waited`, "utf8"));
      expect(waited).toBeGreaterThanOrEqual(400);
      expect((await decrement.exited).code).toBe(0);
      expect((await hold.exited).code).toBe(0);
      expect(world.store.seatRemaining("room-3", "S1")).toBe(3);
    } finally {
      for (const child of children) child.kill();
      world.close();
    }
  }, 20_000);

  it("lets two processes confirm only one receipt for the last seat", async () => {
    const world = await createWorld({ seats: 1 });
    const children: ChildHandle[] = [];
    try {
      const leftToken = await world.issue({ jti: "proc-a", taskId: "task-a" });
      const rightToken = await world.issue({ jti: "proc-b", taskId: "task-b" });
      const leftRef = await taskRefOf(await world.register(leftToken));
      const rightRef = await taskRefOf(await world.register(rightToken));
      expect((await world.chunk(leftRef, leftToken)).status).toBe(204);
      expect((await world.chunk(rightRef, rightToken)).status).toBe(204);
      const left = await world.reserve(await world.sign(leftToken, reservationJson("proc-a")), new Headers({ "x-pilot-defer": HANDLER_SECRET }));
      const right = await world.reserve(await world.sign(rightToken, reservationJson("proc-b")), new Headers({ "x-pilot-defer": HANDLER_SECRET }));
      const leftId = ((await left.json()) as { receiptId: string }).receiptId;
      const rightId = ((await right.json()) as { receiptId: string }).receiptId;
      const first = startChild(["commit", world.filename, leftId], "pipe", world.auditKey.priv);
      const second = startChild(["commit", world.filename, rightId], "pipe", world.auditKey.priv);
      children.push(first, second);
      const results = await Promise.all([first.exited, second.exited]);
      expect(results.map((item) => item.code)).toEqual([0, 0]);
      const parsed = results
        .flatMap((item) => item.lines)
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line) as { pid: number; ok: boolean; status: string | null });
      expect(parsed).toHaveLength(2);
      expect(parsed.every((item) => item.ok && item.pid !== process.pid)).toBe(true);
      expect(parsed.map((item) => item.status).sort()).toEqual(["aborted", "confirmed"]);
      expect(world.store.seatRemaining("room-3", "S1")).toBe(0);
      expect(world.store.inspect(leftRef)).toMatchObject({ pending: 0 });
      expect(world.store.inspect(rightRef)).toMatchObject({ pending: 0 });
    } finally {
      for (const child of children) child.kill();
      world.close();
    }
  }, 20_000);
});
