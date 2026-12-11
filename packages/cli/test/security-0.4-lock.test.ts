// 0.4.0 condition 17 (docs/features/0.4.0-security.md).
// The child processes and `tm` run the built CLI: run `pnpm build` after a source change.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createDelegation } from "../src/delegate.js";
import { readRecord } from "../src/task-files.js";
import { formatStop } from "../src/task-record.js";
import { bin, childEnv, keyFiles, root, SITE, tempDirs } from "./harness.js";

const temp = tempDirs("tm-lock-race-");
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) child.kill();
  await temp.cleanup();
});

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const lockModule = pathToFileURL(path.join(root, "packages/cli/dist/task-files.js")).href;

// One waiter. It starts at a shared time, takes the task lock, and holds a probe file that only one holder can create.
// It prints 1 when another holder was inside at the same time, else 0.
const WAITER = `
import { open, rm } from "node:fs/promises";
const [moduleUrl, home, taskId, probe, startAt] = process.argv.slice(1);
const { withTaskLock } = await import(moduleUrl);
while (Date.now() < Number(startAt)) {}
let overlap = 0;
await withTaskLock(home, taskId, async () => {
  try {
    const handle = await open(probe, "wx");
    await handle.close();
    await new Promise((resolve) => setTimeout(resolve, 25));
    await rm(probe, { force: true });
  } catch (error) {
    if (error && error.code === "EEXIST") overlap = 1;
    else throw error;
  }
});
process.stdout.write(String(overlap));
`;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function deadPid(): number {
  for (let pid = 1_000_000; pid < 1_010_000; pid += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      const errno = typeof error === "object" && error !== null && "code" in error ? (error as { code?: string }).code : "";
      if (errno === "ESRCH") return pid;
    }
  }
  throw new Error("could not find an unused process id");
}

interface Waited {
  code: number | null;
  stdout: string;
  stderr: string;
}

function waiter(home: string, probe: string, startAt: number): Promise<Waited> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", WAITER, lockModule, home, TASK_ID, probe, String(startAt)], { stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

function errorLine(stderr: string): string {
  return (
    stderr
      .split("\n")
      .map((line) => line.trim())
      .find((line) => /^\[?Error\b/.test(line)) ?? stderr.trim().slice(0, 200)
  );
}

async function staleLock(taskDir: string): Promise<void> {
  const lock = path.join(taskDir, "lock");
  await rm(lock, { recursive: true, force: true });
  await mkdir(lock);
  await writeFile(path.join(lock, "pid"), `${deadPid()}\n`);
}

describe("stale lock cleanup (condition 17)", () => {
  it("waiters that find a stale lock at the same moment never hold the lock together, and none fails", async () => {
    const home = await temp.make();
    const taskDir = path.join(home, TASK_ID);
    await mkdir(taskDir, { recursive: true });
    const probe = path.join(taskDir, "probe");
    const rounds = 8;
    const waiters = 6;
    let overlaps = 0;
    const failures: string[] = [];
    const leftovers: string[] = [];
    for (let round = 0; round < rounds; round += 1) {
      await rm(probe, { force: true });
      await staleLock(taskDir);
      const startAt = Date.now() + 400;
      const done = await Promise.all(Array.from({ length: waiters }, () => waiter(home, probe, startAt)));
      for (const result of done) {
        if (result.code !== 0) failures.push(`round ${round}: exit ${result.code}: ${errorLine(result.stderr)}`);
        else if (result.stdout.trim() !== "0") overlaps += 1;
      }
      leftovers.push(...(await readdir(taskDir)).filter((name) => name.toLowerCase().includes("lock")));
    }
    // `leftovers`: nothing of the lock stays behind, neither the lock folder nor a folder used to clear a stale lock.
    expect({ failures, overlaps, leftovers }).toEqual({ failures: [], overlaps: 0, leftovers: [] });
  }, 120_000);
});

describe("long lock wait (condition 17)", () => {
  it("tm stop says on stderr that it is waiting for the lock once it has waited more than five seconds", async () => {
    const dir = await temp.make();
    const home = path.join(dir, "home");
    const keys = await keyFiles(dir);
    const created = await createDelegation({ "principal-key": keys.me, "agent-pub": keys.agentPub, site: SITE, task: "watch", for: "1h", chunk: "1m", out: path.join(dir, "current-mandate.txt") }, home);
    const record = await readRecord(home, created.taskId);
    // A lock held by a live process: this test process.
    const lock = path.join(home, created.taskId, "lock");
    await mkdir(lock);
    await writeFile(path.join(lock, "pid"), `${process.pid}\n`);

    const child = spawn(process.execPath, [bin, "stop", created.taskId], { cwd: root, env: childEnv(home), stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    const started = Date.now();

    // A short wait is silent.
    await delay(2_000);
    expect(stderr).toBe("");
    while (!/lock/i.test(stderr) && Date.now() - started < 9_000) await delay(100);
    expect(stderr).toMatch(/lock/i);
    // The notice names the process that holds the lock.
    expect(stderr).toContain(String(process.pid));
    expect(stdout).toBe("");

    // Once the holder lets go, the command finishes as usual.
    await rm(lock, { recursive: true, force: true });
    expect(await exited).toBe(0);
    expect(stdout).toBe(formatStop(record.current?.exp));
  }, 30_000);
});
