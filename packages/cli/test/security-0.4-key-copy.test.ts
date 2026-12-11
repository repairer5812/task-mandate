// 0.4.0 conditions 11 and 19 (docs/features/0.4.0-security.md).
// The `tm` tests run the built CLI: run `pnpm build` after a source change.
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDelegation } from "../src/delegate.js";
import { runLoop } from "../src/run-loop.js";
import { stopTask } from "../src/task-commands.js";
import { captureStdout, exists, filesContaining, type KeyFiles, keyFiles, modeOf, SITE, tempDirs, tm } from "./harness.js";

const temp = tempDirs("tm-key-copy-");
afterEach(temp.cleanup);

interface Delegated {
  home: string;
  taskId: string;
  taskDir: string;
  copy: string;
  out: string;
  keys: KeyFiles;
}

// The key files and the output file sit outside TM_HOME, so a scan of TM_HOME sees only what `tm` stored.
async function delegated(): Promise<Delegated> {
  const dir = await temp.make();
  const home = path.join(dir, "home");
  const keys = await keyFiles(dir);
  const out = path.join(dir, "current-mandate.txt");
  const ran = await tm(home, ["delegate", "--principal-key", keys.me, "--agent-pub", keys.agentPub, "--site", SITE, "--task", "watch", "--for", "1h", "--chunk", "1m", "--out", out]);
  expect(ran.code, ran.stderr).toBe(0);
  const taskId = ran.stdout.trim();
  const taskDir = path.join(home, taskId);
  return { home, taskId, taskDir, copy: path.join(taskDir, "principal.jwk"), out, keys };
}

async function expectNoPrincipalKey(task: Delegated): Promise<void> {
  expect(await exists(task.copy), "principal.jwk is still in the task folder").toBe(false);
  // No other file under TM_HOME holds the private scalar either.
  expect(await filesContaining(task.home, task.keys.principal.priv.d as string)).toEqual([]);
}

describe("principal key copy (condition 11)", () => {
  it("tm stop leaves no principal private key in the task folder, and the task stays listed", async () => {
    const task = await delegated();
    const stopped = await tm(task.home, ["stop", task.taskId]);
    expect(stopped.code, stopped.stderr).toBe(0);
    await expectNoPrincipalKey(task);
    const listed = await tm(task.home, ["list"]);
    expect(listed.stdout).toContain(task.taskId);
    expect(listed.stdout).toContain("Status: stopped");
    // A runner started after the stop needs no key: it reports the stop and exits 0.
    const run = await tm(task.home, ["run", task.taskId]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toContain("Last chunk expires at");
  }, 30_000);

  it("tm stop removes a copy left beside a stop mark by an older version", async () => {
    const task = await delegated();
    await writeFile(path.join(task.taskDir, "stopped"), "", { mode: 0o600 });
    expect(await exists(path.join(task.taskDir, "stopped"))).toBe(true);
    const stopped = await tm(task.home, ["stop", task.taskId]);
    expect(stopped.code, stopped.stderr).toBe(0);
    await expectNoPrincipalKey(task);
  }, 30_000);

  it("tm run that ends as stopped leaves no principal private key", async () => {
    const task = await delegated();
    await writeFile(path.join(task.taskDir, "stopped"), "", { mode: 0o600 });
    const run = await tm(task.home, ["run", task.taskId]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toContain("Last chunk expires at");
    await expectNoPrincipalKey(task);
  }, 30_000);

  it("tm run that ends as finished leaves no principal private key", async () => {
    const task = await delegated();
    const file = path.join(task.taskDir, "task.json");
    const record = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    record.start = new Date(Date.now() - 7_200_000).toISOString();
    record.end = new Date(Date.now() - 3_600_000).toISOString();
    await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    const run = await tm(task.home, ["run", task.taskId]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toContain("finished");
    await expectNoPrincipalKey(task);
    // Running a finished task again still reports finished. It does not fail on the missing key.
    const again = await tm(task.home, ["run", task.taskId]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stderr).toContain("finished");
  }, 30_000);

  it("a runner already in its loop ends as stopped after the stop removed the key", async () => {
    const dir = await temp.make();
    const home = path.join(dir, "home");
    const keys = await keyFiles(dir);
    const created = await createDelegation({ "principal-key": keys.me, "agent-pub": keys.agentPub, site: SITE, task: "watch", for: "1h", chunk: "1m", out: path.join(dir, "current-mandate.txt") }, home);
    let stops = 0;
    const result = await runLoop({
      home,
      taskId: created.taskId,
      intervalMs: 1,
      maxTicks: 3,
      sleep: async () => {
        if (stops === 0) await captureStdout(() => stopTask(created.taskId, home));
        stops += 1;
      },
    });
    expect(result).toBe("stopped");
    expect(stops).toBe(1);
    expect(await exists(path.join(home, created.taskId, "principal.jwk")), "principal.jwk is still in the task folder").toBe(false);
    expect(await filesContaining(home, keys.principal.priv.d as string)).toEqual([]);
  });
});

describe("TM_HOME permissions (condition 19)", () => {
  // Whether `tm` uses an open folder or refuses it is not checked here. Only the mode is.
  async function delegateInto(home: string, dir: string): Promise<void> {
    const keys = await keyFiles(dir);
    await tm(home, ["delegate", "--principal-key", keys.me, "--agent-pub", keys.agentPub, "--site", SITE, "--task", "watch", "--for", "1h", "--out", path.join(dir, "current-mandate.txt")]);
  }

  it("an existing TM_HOME folder with mode 755 keeps its mode", async () => {
    const dir = await temp.make();
    const home = path.join(dir, "shared");
    await mkdir(home);
    await chmod(home, 0o755);
    await writeFile(path.join(home, "other.txt"), "kept\n");
    await delegateInto(home, dir);
    expect(await modeOf(home)).toBe(0o755);
    expect(await readFile(path.join(home, "other.txt"), "utf8")).toBe("kept\n");
  }, 30_000);

  it("a TM_HOME that is a symbolic link does not change the mode of the folder it points to", async () => {
    const dir = await temp.make();
    const target = path.join(dir, "target");
    const home = path.join(dir, "link");
    await mkdir(target);
    await chmod(target, 0o755);
    await symlink(target, home);
    await delegateInto(home, dir);
    expect(await modeOf(target)).toBe(0o755);
  }, 30_000);
});
