// 0.4.0 conditions 12, 15, and 16 (docs/features/0.4.0-security.md).
// The `tm` tests run the built CLI: run `pnpm build` after a source change.
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { decodeMandateUnverified, issueMandate, PROFILE, PROFILE_V1 } from "@task-mandate/core";
import { CLAIM, openMandate } from "@task-mandate/core/internal";
import { afterEach, describe, expect, it } from "vitest";
import { code, decide, ed25519, signed } from "../../core/test/helpers.js";
import type { Flags } from "../src/cli-shared.js";
import { createDelegation } from "../src/delegate.js";
import { runLoop } from "../src/run-loop.js";
import { readRecord } from "../src/task-files.js";
import { formatStop } from "../src/task-record.js";
import { type KeyFiles, keyFiles, SITE, tempDirs, tm } from "./harness.js";

const temp = tempDirs("tm-input-");
afterEach(temp.cleanup);

function payloadOf(token: string): Record<string, unknown> {
  const decoded = decodeMandateUnverified(token);
  if (!decoded) throw new Error(`not a mandate: ${token.slice(0, 40)}`);
  return decoded.payload;
}

async function profileOf(token: string): Promise<string> {
  const opened = await openMandate(token);
  return opened.ok ? opened.mandate.profile : opened.code;
}

function issueArgs(keys: KeyFiles, extra: string[]): string[] {
  return ["issue", "--principal-key", keys.me, "--agent-pub", keys.agentPub, "--site", SITE, "--task", "reserve", "--resource", "court-3", "--duration", "30m", ...extra];
}

function delegateArgs(keys: KeyFiles, out: string, extra: string[]): string[] {
  return ["delegate", "--principal-key", keys.me, "--agent-pub", keys.agentPub, "--site", SITE, "--task", "reserve", "--resource", "court-3", "--for", "1h", "--chunk", "1m", "--out", out, ...extra];
}

describe("--profile v1 (condition 12)", () => {
  it("tm issue --profile v1 prints a v1 mandate, and without the flag it stays v0", async () => {
    const dir = await temp.make();
    const keys = await keyFiles(dir);
    const v1 = await tm(dir, issueArgs(keys, ["--profile", "v1"]));
    expect(v1.code, v1.stderr).toBe(0);
    expect(payloadOf(v1.stdout)[CLAIM.vct]).toBe(PROFILE_V1.vct);
    expect(await profileOf(v1.stdout)).toBe("v1");
    const plain = await tm(dir, issueArgs(keys, []));
    expect(plain.code, plain.stderr).toBe(0);
    expect(payloadOf(plain.stdout)[CLAIM.vct]).toBe(PROFILE.vct);
    const explicit = await tm(dir, issueArgs(keys, ["--profile", "v0"]));
    expect(explicit.code, explicit.stderr).toBe(0);
    expect(payloadOf(explicit.stdout)[CLAIM.vct]).toBe(PROFILE.vct);
  }, 30_000);

  it("tm delegate --profile v1 with a limit writes a v1 chunk that carries the task id and the task end", async () => {
    const dir = await temp.make();
    const home = path.join(dir, "home");
    const keys = await keyFiles(dir);
    const out = path.join(dir, "current-mandate.txt");
    const ran = await tm(home, delegateArgs(keys, out, ["--max-actions", "2", "--profile", "v1"]));
    expect(ran.code, ran.stderr).toBe(0);
    const taskId = ran.stdout.trim();
    const record = await readRecord(home, taskId);
    const token = (await readFile(out, "utf8")).trim();
    const payload = payloadOf(token);
    expect(payload[CLAIM.vct]).toBe(PROFILE_V1.vct);
    expect(payload[CLAIM.tid]).toBe(taskId);
    expect(payload[CLAIM.tend]).toBe(Math.floor(Date.parse(record.end) / 1000));
    expect(payload[CLAIM.limits]).toEqual({ [CLAIM.maxActions]: 2 });
    expect(await profileOf(token)).toBe("v1");
    // A site route that takes only v1 allows the chunk and counts it.
    const now = new Date();
    const decision = await decide(await signed(token, keys.agent.priv, now), { route: { requireTask: { type: "reserve", resource: "court-3" }, requireProfile: "v1" }, now });
    expect(code(decision)).toBe("allow");
  }, 30_000);

  it("tm delegate without --profile stays v0, and an unknown profile is refused", async () => {
    const dir = await temp.make();
    const home = path.join(dir, "home");
    const keys = await keyFiles(dir);
    const out = path.join(dir, "current-mandate.txt");
    const plain = await tm(home, delegateArgs(keys, out, []));
    expect(plain.code, plain.stderr).toBe(0);
    expect(payloadOf(await readFile(out, "utf8"))[CLAIM.vct]).toBe(PROFILE.vct);
    for (const command of [issueArgs(keys, ["--profile", "v2"]), delegateArgs(keys, path.join(dir, "other.txt"), ["--profile", "v2"])]) {
      const ran = await tm(home, command);
      expect(ran.code, command[0]).not.toBe(0);
      expect(ran.stdout, command[0]).toBe("");
    }
  }, 30_000);

  it("a renewed chunk of a v1 task is v1 with the same task id and task end", async () => {
    const dir = await temp.make();
    const home = path.join(dir, "home");
    const keys = await keyFiles(dir);
    const out = path.join(dir, "current-mandate.txt");
    // `profile` is the parsed --profile flag. The cast keeps this file compiling before Flags has the field.
    const flags = { "principal-key": keys.me, "agent-pub": keys.agentPub, site: SITE, task: "reserve", resource: "court-3", "max-actions": "2", for: "1h", chunk: "1m", out, profile: "v1" } as Flags;
    const created = await createDelegation(flags, home);
    const record = await readRecord(home, created.taskId);
    expect(payloadOf(await readFile(out, "utf8"))[CLAIM.vct]).toBe(PROFILE_V1.vct);
    const exp = Date.parse(record.current!.exp);
    const result = await runLoop({
      home,
      taskId: created.taskId,
      now: () => new Date(exp - 20_000),
      maxTicks: 1,
      sleep: async () => {
        throw new Error("waited");
      },
    });
    expect(result).toBe("issued");
    const renewed = payloadOf(await readFile(out, "utf8"));
    expect(renewed[CLAIM.exp]).not.toBe(Math.floor(exp / 1000));
    expect(renewed[CLAIM.vct]).toBe(PROFILE_V1.vct);
    expect(renewed[CLAIM.tid]).toBe(created.taskId);
    expect(renewed[CLAIM.tend]).toBe(Math.floor(Date.parse(record.end) / 1000));
    expect(renewed[CLAIM.limits]).toEqual({ [CLAIM.maxActions]: 2 });
  });
});

describe("control characters in --task and --resource (condition 15)", () => {
  // C0 controls, DEL, and the C1 range (U+0080 to U+009F). Some terminals read C1 codes such as CSI and OSC as escapes.
  const controls: { name: string; char: string }[] = [
    { name: "line feed", char: "\n" },
    { name: "carriage return", char: "\r" },
    { name: "tab", char: "\t" },
    { name: "escape", char: "\u001b" },
    { name: "delete", char: "\u007f" },
    { name: "C1 CSI", char: "\u009b" },
    { name: "C1 NEL", char: "\u0085" },
    { name: "C1 DCS", char: "\u0090" },
    { name: "C1 OSC", char: "\u009d" },
  ];

  function args(keys: KeyFiles, command: "issue" | "delegate", task: string, resource: string): string[] {
    const tail = command === "issue" ? ["--duration", "30m"] : ["--for", "1h"];
    return [command, "--principal-key", keys.me, "--agent-pub", keys.agentPub, "--site", SITE, "--task", task, "--resource", resource, ...tail];
  }

  async function taskFolders(home: string): Promise<string[]> {
    try {
      return await readdir(home);
    } catch {
      return [];
    }
  }

  it("tm issue refuses them and prints no mandate", async () => {
    const dir = await temp.make();
    const keys = await keyFiles(dir);
    for (const control of controls) {
      for (const [task, resource] of [
        [`reserve${control.char}Status: finished`, "court-3"],
        ["reserve", `court-3${control.char}[31m`],
      ] as const) {
        const ran = await tm(dir, args(keys, "issue", task, resource));
        const label = `${control.name} in ${task === "reserve" ? "--resource" : "--task"}`;
        expect(ran.code, label).not.toBe(0);
        expect(ran.stdout, label).toBe("");
      }
    }
  }, 60_000);

  it("tm delegate refuses them and creates no task", async () => {
    const dir = await temp.make();
    const home = path.join(dir, "home");
    const keys = await keyFiles(dir);
    for (const control of controls) {
      for (const [task, resource] of [
        [`watch${control.char}Status: finished`, "court-3"],
        ["watch", `court-3${control.char}[31m`],
      ] as const) {
        const ran = await tm(home, args(keys, "delegate", task, resource));
        const label = `${control.name} in ${task === "watch" ? "--resource" : "--task"}`;
        expect(ran.code, label).not.toBe(0);
        expect(ran.stdout, label).toBe("");
        expect(await taskFolders(home), label).toEqual([]);
      }
    }
  }, 60_000);

  it("spaces, punctuation, and non-ASCII letters are still accepted", async () => {
    const dir = await temp.make();
    const home = path.join(dir, "home");
    const keys = await keyFiles(dir);
    const issued = await tm(dir, args(keys, "issue", "watch-and-reserve", "court 3 (north), 코트"));
    expect(issued.code, issued.stderr).toBe(0);
    expect(payloadOf(issued.stdout)[CLAIM.task]).toEqual({ type: "watch-and-reserve", resource: "court 3 (north), 코트" });
    const delegated = await tm(home, args(keys, "delegate", "urn:example:reserve:v1", "court 3 (north), 코트"));
    expect(delegated.code, delegated.stderr).toBe(0);
  }, 30_000);
});

describe("tm stop expiry (condition 16)", () => {
  async function delegated(): Promise<{ home: string; taskId: string; out: string; recorded: string; keys: KeyFiles }> {
    const dir = await temp.make();
    const home = path.join(dir, "home");
    const keys = await keyFiles(dir);
    const out = path.join(dir, "current-mandate.txt");
    const ran = await tm(home, delegateArgs(keys, out, []));
    expect(ran.code, ran.stderr).toBe(0);
    const taskId = ran.stdout.trim();
    const record = await readRecord(home, taskId);
    return { home, taskId, out, recorded: record.current!.exp, keys };
  }

  it("prints current.exp from the task record when the output file is gone", async () => {
    const task = await delegated();
    await rm(task.out);
    const stopped = await tm(task.home, ["stop", task.taskId]);
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(stopped.stdout).toBe(formatStop(task.recorded));
  }, 30_000);

  it("prints current.exp from the task record when the output file holds another token", async () => {
    const task = await delegated();
    const stranger = await ed25519();
    const other = await issueMandate({ principalKey: stranger.priv, agentPublicKey: task.keys.agent.pub, audience: SITE, task: { type: "reserve" }, durationSec: 1 });
    expect(payloadOf(other)[CLAIM.exp]).not.toBe(Math.floor(Date.parse(task.recorded) / 1000));
    await writeFile(task.out, `${other}\n`, { mode: 0o600 });
    const stopped = await tm(task.home, ["stop", task.taskId]);
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(stopped.stdout).toBe(formatStop(task.recorded));
  }, 30_000);

  it("prints current.exp from the task record when the output file is not a mandate", async () => {
    const task = await delegated();
    await writeFile(task.out, "not a mandate\n", { mode: 0o600 });
    const stopped = await tm(task.home, ["stop", task.taskId]);
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(stopped.stdout).toBe(formatStop(task.recorded));
  }, 30_000);
});
