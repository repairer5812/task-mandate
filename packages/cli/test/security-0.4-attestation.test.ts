// 0.4.0 condition 18 (docs/features/0.4.0-security.md).
// Renewal rereads the person attestation file. A file that no longer fits the task must not be signed into a chunk.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { decodeMandateUnverified, issuePersonAttestation } from "@task-mandate/core";
import { CLAIM } from "@task-mandate/core/internal";
import { afterEach, describe, expect, it } from "vitest";
import { ed25519, type KeyPair } from "../../core/test/helpers.js";
import { createDelegation } from "../src/delegate.js";
import { runLoop } from "../src/run-loop.js";
import { readRecord } from "../src/task-files.js";
import { keyFiles, SITE, tempDirs } from "./harness.js";

const temp = tempDirs("tm-attestation-");
afterEach(temp.cleanup);

const ISSUER = "https://idp.example";
const SECRET = "attestation-test-secret";

interface Task {
  home: string;
  taskId: string;
  out: string;
  paFile: string;
  idp: KeyPair;
  principal: KeyPair;
  renewAt: Date;
  attest: (over?: { personId?: string; audience?: string; principalPublicKey?: JsonWebKey }) => Promise<string>;
}

async function delegated(): Promise<Task> {
  const dir = await temp.make();
  const home = path.join(dir, "home");
  const keys = await keyFiles(dir);
  const idp = await ed25519();
  const attest: Task["attest"] = (over = {}) => issuePersonAttestation({ idpKey: idp.priv, idpIssuer: ISSUER, secret: SECRET, personId: "person-1", audience: SITE, principalPublicKey: keys.principal.pub, durationSec: 30 * 86_400, ...over });
  const paFile = path.join(dir, "pa.txt");
  await writeFile(paFile, `${await attest()}\n`, { mode: 0o600 });
  const out = path.join(dir, "current-mandate.txt");
  const created = await createDelegation({ "principal-key": keys.me, "agent-pub": keys.agentPub, site: SITE, task: "reserve", for: "1h", chunk: "1m", "person-attestation": paFile, out }, home);
  const record = await readRecord(home, created.taskId);
  // 20 seconds before the first chunk ends: inside the renewal half of a one-minute chunk.
  return { home, taskId: created.taskId, out, paFile, idp, principal: keys.principal, renewAt: new Date(Date.parse(record.current!.exp) - 20_000), attest };
}

function segment(token: string, index: number): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[index] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
}

// Sign the same header with changed claims, using the issuer key, so only the named claim differs from a real attestation.
async function resign(token: string, idp: KeyPair, change: (claims: Record<string, unknown>) => void): Promise<string> {
  const claims = segment(token, 1);
  change(claims);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${encode(segment(token, 0))}.${encode(claims)}`;
  const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: idp.priv.x, d: idp.priv.d }, { name: "Ed25519" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
}

async function renew(task: Task): Promise<string> {
  try {
    return await runLoop({
      home: task.home,
      taskId: task.taskId,
      now: () => task.renewAt,
      maxTicks: 1,
      sleep: async () => {
        throw new Error("waited");
      },
    });
  } catch (error) {
    return `threw: ${error instanceof Error ? error.message : String(error)}`;
  }
}

// Replace the attestation file, run one renewal tick, and require that no chunk was issued or stored.
async function expectRefused(task: Task, replacement: string, label: string): Promise<void> {
  const before = { out: await readFile(task.out, "utf8"), current: (await readRecord(task.home, task.taskId)).current };
  await writeFile(task.paFile, `${replacement}\n`, { mode: 0o600 });
  const outcome = await renew(task);
  expect(outcome, label).not.toBe("issued");
  expect(await readFile(task.out, "utf8"), label).toBe(before.out);
  expect((await readRecord(task.home, task.taskId)).current, label).toEqual(before.current);
}

async function expectIssued(task: Task, replacement: string): Promise<void> {
  await writeFile(task.paFile, `${replacement}\n`, { mode: 0o600 });
  expect(await renew(task)).toBe("issued");
  expect(decodeMandateUnverified(await readFile(task.out, "utf8"))?.payload[CLAIM.pa]).toBe(replacement);
}

describe("attestation reread on renewal (condition 18)", () => {
  it("a fresh attestation for the same person, site, and principal key is used", async () => {
    const task = await delegated();
    const fresh = await task.attest();
    expect(segment(fresh, 1).sub).toBe(segment((await readFile(task.paFile, "utf8")).trim(), 1).sub);
    await expectIssued(task, fresh);
  });

  it("an attestation bound to another principal key, or to no key, is not signed into a chunk", async () => {
    const task = await delegated();
    const stranger = await ed25519();
    const otherKey = await task.attest({ principalPublicKey: stranger.pub });
    expect(segment(otherKey, 1).sub).toBe(segment((await readFile(task.paFile, "utf8")).trim(), 1).sub);
    await expectRefused(task, otherKey, "cnf.jwk is another key");
    const noKey = await resign(await task.attest(), task.idp, (claims) => {
      delete claims.cnf;
    });
    await expectRefused(task, noKey, "cnf is missing");
    // The task still renews once the file fits again.
    await expectIssued(task, await task.attest());
  });

  it("an attestation for another site is not signed into a chunk", async () => {
    const task = await delegated();
    const otherSite = await resign(await task.attest(), task.idp, (claims) => {
      claims.aud = "https://other.example";
    });
    expect(segment(otherSite, 1).sub).toBe(segment((await readFile(task.paFile, "utf8")).trim(), 1).sub);
    await expectRefused(task, otherSite, "aud is another site");
    await expectRefused(task, await task.attest({ audience: "https://other.example" }), "issued for another site");
  });

  it("an attestation whose sub differs from the first chunk is not signed into a chunk", async () => {
    const task = await delegated();
    const first = decodeMandateUnverified(await readFile(task.out, "utf8"))?.payload[CLAIM.sub];
    const otherPerson = await task.attest({ personId: "person-2" });
    expect(segment(otherPerson, 1).sub).not.toBe(first);
    await expectRefused(task, otherPerson, "sub is another person");
    await expectIssued(task, await task.attest());
  });
});
