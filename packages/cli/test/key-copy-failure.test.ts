// A delegation that fails part way must not leave the principal key copy in TM_HOME.
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { keyFiles, SITE, tempDirs, tm } from "./harness.js";

const temp = tempDirs("tm-key-copy-failure-");
afterEach(temp.cleanup);

async function filesUnder(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { recursive: true })).map(String);
  } catch {
    return [];
  }
}

describe("tm delegate failure", () => {
  it("removes the key copy when the output file cannot be written", async () => {
    const dir = await temp.make();
    const home = path.join(dir, "home");
    const keys = await keyFiles(dir);
    const blocker = path.join(dir, "blocker");
    await writeFile(blocker, "not a folder\n");
    const ran = await tm(home, ["delegate", "--principal-key", keys.me, "--agent-pub", keys.agentPub, "--site", SITE, "--task", "reserve", "--for", "1h", "--out", path.join(blocker, "mandate.txt")]);
    expect(ran.code).not.toBe(0);
    expect((await filesUnder(home)).filter((name) => name.endsWith("principal.jwk"))).toEqual([]);
  });
});
