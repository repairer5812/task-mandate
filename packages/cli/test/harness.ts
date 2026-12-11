import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ed25519, type KeyPair } from "../../core/test/helpers.js";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
/** The built CLI. Run `pnpm build` after a source change, or these tests see the old build. */
export const bin = path.join(root, "packages/cli/dist/cli.js");
export const SITE = "https://court.example";

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Environment for a child `tm`. FORCE_COLOR is dropped: with NO_COLOR also set, Node prints a warning on stderr
 * at start-up, which is not `tm` output. Test environment only.
 */
export function childEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TM_HOME: home };
  delete env.FORCE_COLOR;
  return env;
}

/** Run the built `tm`. A non-zero exit comes back as `code`, not as a rejection. */
export function tm(home: string, args: string[]): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(process.execPath, [bin, ...args], { cwd: root, env: childEnv(home), encoding: "utf8" }, (error, stdout, stderr) => {
      const exit = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code: exit, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Temporary folders removed by `cleanup`. */
export function tempDirs(prefix: string): { make: () => Promise<string>; cleanup: () => Promise<void> } {
  const dirs: string[] = [];
  return {
    make: async () => {
      const dir = await mkdtemp(path.join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    cleanup: async () => {
      await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
    },
  };
}

export interface KeyFiles {
  principal: KeyPair;
  agent: KeyPair;
  me: string;
  agentPub: string;
}

/** Write a principal private key and an agent public key into `dir`. */
export async function keyFiles(dir: string): Promise<KeyFiles> {
  const principal = await ed25519();
  const agent = await ed25519();
  const me = path.join(dir, "me.json");
  const agentPub = path.join(dir, "agent.pub.json");
  await writeFile(me, `${JSON.stringify(principal.priv, null, 2)}\n`, { mode: 0o600 });
  await writeFile(agentPub, `${JSON.stringify(agent.pub, null, 2)}\n`, { mode: 0o600 });
  return { principal, agent, me, agentPub };
}

export function modeOf(file: string): Promise<number> {
  return stat(file).then((info) => info.mode & 0o777);
}

export async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** Files under `dir` whose text contains `needle`. */
export async function filesContaining(dir: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return hits;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    const info = await stat(file);
    if (info.isDirectory()) hits.push(...(await filesContaining(file, needle)));
    else if ((await readFile(file, "utf8")).includes(needle)) hits.push(file);
  }
  return hits;
}

/** Call `fn` with stdout captured. Returns what was written. */
export async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const original = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = original;
  }
  return chunks.join("");
}
