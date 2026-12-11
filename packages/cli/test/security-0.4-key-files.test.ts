// 0.4.0 conditions 13 and 14 (docs/features/0.4.0-security.md).
// These tests run the built CLI: run `pnpm build` after a source change.
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exists, keyFiles, modeOf, SITE, tempDirs, tm } from "./harness.js";

const temp = tempDirs("tm-key-files-");
afterEach(temp.cleanup);

async function leftovers(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
}

describe("keygen does not overwrite (condition 13)", () => {
  it("tm keygen fails when the key file exists and leaves the pair as it was", async () => {
    const dir = await temp.make();
    const me = path.join(dir, "me.json");
    const pub = path.join(dir, "me.pub.json");
    expect((await tm(dir, ["keygen", "--out", me])).code).toBe(0);
    const before = { key: await readFile(me, "utf8"), pub: await readFile(pub, "utf8") };
    const again = await tm(dir, ["keygen", "--out", me]);
    expect(again.code).not.toBe(0);
    expect(again.stderr).not.toBe("");
    expect(await readFile(me, "utf8")).toBe(before.key);
    expect(await readFile(pub, "utf8")).toBe(before.pub);
    expect(await leftovers(dir)).toEqual([]);
  }, 30_000);

  it("tm keygen fails when only the public sibling exists, and writes no private key", async () => {
    const dir = await temp.make();
    const me = path.join(dir, "me.json");
    const pub = path.join(dir, "me.pub.json");
    await writeFile(pub, "kept\n");
    const ran = await tm(dir, ["keygen", "--out", me]);
    expect(ran.code).not.toBe(0);
    expect(await readFile(pub, "utf8")).toBe("kept\n");
    expect(await exists(me)).toBe(false);
    expect(await leftovers(dir)).toEqual([]);
  }, 30_000);

  it("tm keygen --force replaces the pair", async () => {
    const dir = await temp.make();
    const me = path.join(dir, "me.json");
    const pub = path.join(dir, "me.pub.json");
    expect((await tm(dir, ["keygen", "--out", me])).code).toBe(0);
    const before = JSON.parse(await readFile(me, "utf8")) as JsonWebKey;
    const forced = await tm(dir, ["keygen", "--out", me, "--force"]);
    expect(forced.code, forced.stderr).toBe(0);
    const after = JSON.parse(await readFile(me, "utf8")) as JsonWebKey;
    const afterPub = JSON.parse(await readFile(pub, "utf8")) as JsonWebKey;
    expect(typeof after.d).toBe("string");
    expect(after.d).not.toBe(before.d);
    expect(afterPub.x).toBe(after.x);
    expect(afterPub.d).toBeUndefined();
    expect(await modeOf(me)).toBe(0o600);
    expect(await modeOf(pub)).toBe(0o600);
  }, 30_000);

  it("tm idp keygen fails when the file exists, and --force replaces it", async () => {
    const dir = await temp.make();
    const idp = path.join(dir, "idp.json");
    expect((await tm(dir, ["idp", "keygen", "--out", idp])).code).toBe(0);
    const before = await readFile(idp, "utf8");
    const again = await tm(dir, ["idp", "keygen", "--out", idp]);
    expect(again.code).not.toBe(0);
    expect(again.stderr).not.toBe("");
    expect(await readFile(idp, "utf8")).toBe(before);
    expect(await leftovers(dir)).toEqual([]);
    const forced = await tm(dir, ["idp", "keygen", "--out", idp, "--force"]);
    expect(forced.code, forced.stderr).toBe(0);
    const after = JSON.parse(await readFile(idp, "utf8")) as { secret: string; jwk: JsonWebKey };
    expect(after.secret).not.toBe((JSON.parse(before) as { secret: string }).secret);
    expect(typeof after.jwk.d).toBe("string");
    expect(await modeOf(idp)).toBe(0o600);
  }, 30_000);
});

describe("unreadable key file message (condition 14)", () => {
  // Not a real key. V8 quotes about ten characters of the input in some JSON.parse messages.
  const seed = "Zq7Xw9Kp".repeat(5);
  const shapes: { name: string; text: string }[] = [
    { name: "unquoted value", text: `{"kty":"OKP","crv":"Ed25519","x":"AAAA","d":${seed}}` },
    { name: "raw text", text: `${seed}\n` },
    { name: "key=value text", text: `d=${seed}\n` },
  ];

  function expectNoContent(ran: { code: number; stdout: string; stderr: string }, file: string, label: string): void {
    expect(ran.code, label).not.toBe(0);
    expect(ran.stderr, label).toContain(path.basename(file));
    for (const text of [ran.stderr, ran.stdout]) {
      expect(text, label).not.toContain(seed.slice(0, 4));
      expect(text, label).not.toContain("AAAA");
    }
  }

  it("tm issue and tm delegate do not print the content of a principal key file that is not JSON", async () => {
    const dir = await temp.make();
    const keys = await keyFiles(dir);
    for (const shape of shapes) {
      const file = path.join(dir, "broken.json");
      await writeFile(file, shape.text, { mode: 0o600 });
      const issued = await tm(dir, ["issue", "--principal-key", file, "--agent-pub", keys.agentPub, "--site", SITE, "--task", "reserve", "--duration", "30m"]);
      expectNoContent(issued, file, `issue, ${shape.name}`);
      const delegated = await tm(path.join(dir, "home"), ["delegate", "--principal-key", file, "--agent-pub", keys.agentPub, "--site", SITE, "--task", "reserve", "--for", "1h"]);
      expectNoContent(delegated, file, `delegate, ${shape.name}`);
    }
  }, 60_000);

  it("tm idp attest does not print the content of an issuer key file that is not JSON", async () => {
    const dir = await temp.make();
    const keys = await keyFiles(dir);
    const principalPub = path.join(dir, "me.pub.json");
    await writeFile(principalPub, JSON.stringify(keys.principal.pub));
    for (const shape of shapes) {
      const file = path.join(dir, "idp-broken.json");
      await writeFile(file, shape.text, { mode: 0o600 });
      const ran = await tm(dir, ["idp", "attest", "--idp", file, "--person", "person-1", "--site", SITE, "--principal-pub", principalPub, "--duration", "1d"]);
      expectNoContent(ran, file, `idp attest, ${shape.name}`);
    }
  }, 60_000);
});
