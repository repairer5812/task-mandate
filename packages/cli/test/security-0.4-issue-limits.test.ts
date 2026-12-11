// tm issue --profile v1 --max-actions fills task id and task end when the caller does not pass them.
// The command runs the built CLI: run `pnpm build` after a source change.
import { decodeMandateUnverified, PROFILE_V1 } from "@task-mandate/core";
import { CLAIM } from "@task-mandate/core/internal";
import { afterEach, describe, expect, it } from "vitest";
import { keyFiles, SITE, tempDirs, tm } from "./harness.js";

const temp = tempDirs("tm-issue-v1-");
afterEach(temp.cleanup);

describe("tm issue v1 with a limit", () => {
  it("fills a random task id and sets the task end to the chunk expiry", async () => {
    const dir = await temp.make();
    const keys = await keyFiles(dir);
    const ran = await tm(dir, ["issue", "--principal-key", keys.me, "--agent-pub", keys.agentPub, "--site", SITE, "--task", "reserve", "--resource", "court-3", "--max-actions", "3", "--duration", "30m", "--profile", "v1"]);
    expect(ran.code, ran.stderr).toBe(0);
    const payload = decodeMandateUnverified(ran.stdout)?.payload;
    if (!payload) throw new Error("not a mandate");
    expect(payload[CLAIM.vct]).toBe(PROFILE_V1.vct);
    expect(payload[CLAIM.tid]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(payload[CLAIM.tend]).toBe(payload[CLAIM.exp]);
    expect(payload[CLAIM.limits]).toEqual({ [CLAIM.maxActions]: 3 });
  }, 30_000);
});
