// 0.4.0 condition 32 (docs/features/0.4.0-security.md): the release gate in scripts/release/supply.ts.
// `runSupply` is run against a throwaway git repository, with a stand-in `pnpm` first on PATH that prints a prepared audit result.
// Secret-shaped strings are built at run time, so this file never matches the patterns it tests.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runSupply } from "../scripts/release/supply.js";

const CLEAN_AUDIT = JSON.stringify({ actions: [], advisories: {}, muted: [], metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 }, dependencies: 34, devDependencies: 0, optionalDependencies: 0, totalDependencies: 34 } }, null, 2);
// What `pnpm audit --prod --json` printed, with exit code 0, when the registry could not be reached (pnpm 10.34.9).
const REGISTRY_ERROR = JSON.stringify({ error: { code: "ECONNREFUSED", message: "request to http://127.0.0.1:9/-/npm/v1/security/audits/quick failed, reason: connect ECONNREFUSED 127.0.0.1:9" } }, null, 2);

const dirs: string[] = [];
const savedEnv = { PATH: process.env.PATH, out: process.env.FAKE_PNPM_AUDIT_OUT, code: process.env.FAKE_PNPM_AUDIT_CODE };
let fakeBin = "";

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeAll(() => {
  fakeBin = tempDir("tm-fake-pnpm-");
  const script = ["#!/bin/sh", 'for arg in "$@"; do', '  case "$arg" in', '    audit) cat "$FAKE_PNPM_AUDIT_OUT"; exit "$FAKE_PNPM_AUDIT_CODE" ;;', "    licenses) printf '{}\\n'; exit 0 ;;", "  esac", "done", "exit 0", ""].join("\n");
  writeFileSync(path.join(fakeBin, "pnpm"), script);
  chmodSync(path.join(fakeBin, "pnpm"), 0o755);
});

afterEach(() => {
  process.env.PATH = savedEnv.PATH;
  if (savedEnv.out === undefined) delete process.env.FAKE_PNPM_AUDIT_OUT;
  else process.env.FAKE_PNPM_AUDIT_OUT = savedEnv.out;
  if (savedEnv.code === undefined) delete process.env.FAKE_PNPM_AUDIT_CODE;
  else process.env.FAKE_PNPM_AUDIT_CODE = savedEnv.code;
});

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(repo: string, args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd: repo, stdio: "pipe" });
}

/** A git repository with one commit per entry. A `null` content deletes the file in that commit. */
function repoWith(commits: Record<string, string | null>[]): string {
  const repo = tempDir("tm-supply-repo-");
  git(repo, ["init", "-q"]);
  writeFileSync(path.join(repo, "README.md"), "fixture\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  for (const files of commits) {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(repo, name);
      if (content === null) rmSync(file);
      else {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
    }
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "change"]);
  }
  return repo;
}

/** Run the gate with the stand-in pnpm printing `audit` and exiting with `auditCode`. */
function supply(repo: string, audit: string = CLEAN_AUDIT, auditCode = 0): string | undefined {
  const file = path.join(tempDir("tm-supply-audit-"), "audit.out");
  writeFileSync(file, audit);
  process.env.PATH = `${fakeBin}${path.delimiter}${savedEnv.PATH ?? ""}`;
  process.env.FAKE_PNPM_AUDIT_OUT = file;
  process.env.FAKE_PNPM_AUDIT_CODE = String(auditCode);
  return runSupply(repo);
}

async function privateJwk(): Promise<JsonWebKey> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return crypto.subtle.exportKey("jwk", pair.privateKey);
}

const alnum = (length: number) => "aB3dE6gH9".repeat(Math.ceil(length / 9)).slice(0, length);
const npmToken = () => `npm_${alnum(36)}`;
const fineGrainedToken = () => `github_pat_${alnum(22)}_${alnum(59)}`;
const oauthToken = () => `gho_${alnum(36)}`;

describe("release gate: audit result (condition 32)", () => {
  it("a clean audit and a clean repository pass", () => {
    expect(supply(repoWith([]))).toBeUndefined();
  });

  it("high or critical findings fail", () => {
    const report = (counts: Record<string, number>) => JSON.stringify({ metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, ...counts } } });
    const repo = repoWith([]);
    expect(supply(repo, report({ high: 1 }), 1)).toBeTypeOf("string");
    expect(supply(repo, report({ critical: 2 }), 1)).toBeTypeOf("string");
  });

  it("a registry error is a failure, whatever the exit code", () => {
    const repo = repoWith([]);
    expect(supply(repo, REGISTRY_ERROR, 0)).toBeTypeOf("string");
    expect(supply(repo, REGISTRY_ERROR, 1)).toBeTypeOf("string");
  });

  it("output with no vulnerability counts is a failure", () => {
    const repo = repoWith([]);
    expect(supply(repo, "{}", 0), "empty object").toBeTypeOf("string");
    expect(supply(repo, JSON.stringify({ metadata: {} }), 0), "metadata without counts").toBeTypeOf("string");
    expect(supply(repo, " ERR_PNPM_AUDIT_BAD_RESPONSE  The audit endpoint responded with 503\n", 0), "text that is not JSON").toBeTypeOf("string");
    expect(supply(repo, "", 0), "no output").toBeTypeOf("string");
  });
});

describe("release gate: secrets in git history (condition 32)", () => {
  it("finds a private JWK, pretty-printed or compact", async () => {
    const jwk = await privateJwk();
    const result = supply(repoWith([{ "leak/pretty.json": `${JSON.stringify(jwk, null, 2)}\n`, "leak/compact.json": JSON.stringify(jwk) }]));
    expect(result).toBeTypeOf("string");
    expect(result).toContain("leak/pretty.json");
    expect(result).toContain("leak/compact.json");
  });

  it("finds a private JWK that a later commit deleted", async () => {
    const jwk = await privateJwk();
    const result = supply(repoWith([{ "leak/gone.json": JSON.stringify(jwk, null, 2) }, { "leak/gone.json": null }]));
    expect(result).toBeTypeOf("string");
    expect(result).toContain("leak/gone.json");
  });

  it("finds npm, GitHub fine-grained, and GitHub OAuth token shapes", () => {
    const result = supply(repoWith([{ "leak/npmrc.txt": `//registry.example/:token=${npmToken()}\n`, "leak/pat.txt": `${fineGrainedToken()}\n`, "leak/oauth.txt": `token: ${oauthToken()}\n` }]));
    expect(result).toBeTypeOf("string");
    expect(result).toContain("leak/npmrc.txt");
    expect(result).toContain("leak/pat.txt");
    expect(result).toContain("leak/oauth.txt");
  });

  it("skips vectors/keys.json at the repository root, and only that path", async () => {
    const jwk = await privateJwk();
    const text = `${JSON.stringify({ note: "Fixed keys for tests only.", principal: jwk }, null, 2)}\n`;
    expect(supply(repoWith([{ "vectors/keys.json": text }]))).toBeUndefined();
    const nested = supply(repoWith([{ "vectors/keys.json": text, "packages/x/vectors/keys.json": text, "vectors/other.json": text }]));
    expect(nested).toBeTypeOf("string");
    expect(nested).toContain("packages/x/vectors/keys.json");
    expect(nested).toContain("vectors/other.json");
  });

  it("does not flag a public JWK or a short d value", async () => {
    const jwk = await privateJwk();
    const publicOnly = { kty: jwk.kty, crv: jwk.crv, x: jwk.x };
    expect(supply(repoWith([{ "keys/agent.pub.json": `${JSON.stringify(publicOnly, null, 2)}\n`, "data/point.json": '{ "d": "M 0 0 L 10 10" }\n' }]))).toBeUndefined();
  });
});
