// A task created by 0.3.0 has no `subject` in task.json. Renewal recovers it from the last chunk the principal key signed.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { issuePersonAttestation } from "@task-mandate/core";
import { afterEach, describe, expect, it } from "vitest";
import { ed25519 } from "../../core/test/helpers.js";
import { createDelegation } from "../src/delegate.js";
import { runLoop } from "../src/run-loop.js";
import { readRecord } from "../src/task-files.js";
import { keyFiles, SITE, tempDirs } from "./harness.js";

const temp = tempDirs("tm-legacy-subject-");
afterEach(temp.cleanup);

describe("0.3.0 task records", () => {
  it("renews with the recovered subject, keeps it, and refuses an attestation for someone else", async () => {
    const dir = await temp.make();
    const home = path.join(dir, "home");
    const keys = await keyFiles(dir);
    const idp = await ed25519();
    const attest = (personId: string) => issuePersonAttestation({ idpKey: idp.priv, idpIssuer: "https://idp.example", secret: "legacy-secret", personId, audience: SITE, principalPublicKey: keys.principal.pub, durationSec: 30 * 86400 });
    const paFile = path.join(dir, "pa.txt");
    await writeFile(paFile, `${await attest("person-1")}\n`, { mode: 0o600 });
    const out = path.join(dir, "current-mandate.txt");
    const created = await createDelegation({ "principal-key": keys.me, "agent-pub": keys.agentPub, site: SITE, task: "reserve", for: "1h", chunk: "1m", "person-attestation": paFile, out }, home);
    const taskFile = path.join(home, created.taskId, "task.json");
    const legacy = JSON.parse(await readFile(taskFile, "utf8")) as Record<string, unknown>;
    const subject = legacy.subject;
    delete legacy.subject;
    await writeFile(taskFile, `${JSON.stringify(legacy, null, 2)}\n`, { mode: 0o600 });
    const first = await readRecord(home, created.taskId);
    let renewAt = new Date(Date.parse(first.current?.exp ?? "") - 20_000);
    const tick = () => runLoop({ home, taskId: created.taskId, now: () => renewAt, maxTicks: 1, sleep: async () => {} }).catch((error: unknown) => `threw: ${error instanceof Error ? error.message : String(error)}`);

    // An attestation swapped before the first renewal is refused: the subject comes from the signed chunk.
    const original = await readFile(paFile, "utf8");
    await writeFile(paFile, `${await attest("person-2")}\n`, { mode: 0o600 });
    expect(await tick()).not.toBe("issued");
    await writeFile(paFile, original, { mode: 0o600 });

    expect(await tick()).toBe("issued");
    expect((await readRecord(home, created.taskId)).subject).toBe(subject);

    await writeFile(paFile, `${await attest("person-2")}\n`, { mode: 0o600 });
    const recorded = await readRecord(home, created.taskId);
    renewAt = new Date(Date.parse(recorded.current?.exp ?? "") - 20_000);
    expect(await tick()).not.toBe("issued");
  });
});
