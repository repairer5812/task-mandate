import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseDuration } from "./duration.js";

/** Command summary printed when arguments are missing. */
export const USAGE = `Usage:
  tm keygen --out key.json [--force]
  tm idp keygen --out idp.json [--force]
  tm idp attest --idp idp.json --person <person-id> --site https://court.example --principal-pub me.pub.json --duration 30d [--out pa.txt]
  tm issue --principal-key me.json --agent-pub agent.pub.json --site https://court.example --task reserve [--resource court-3] [--max-actions 1] --duration 30m [--profile v0|v1] [--person-attestation pa.txt] [--out mandate.txt]
  tm inspect mandate.txt
  tm delegate --principal-key me.json --agent-pub agent.pub.json --site https://court.example --task watch-and-reserve [--resource court-3] [--max-actions 1] --for 7d [--chunk 10m] [--profile v0|v1] [--person-attestation pa.txt] [--out ./current-mandate.txt]
  tm run <task-id>
  tm list
  tm stop <task-id>`;

export interface Flags {
  out?: string;
  "principal-key"?: string;
  "agent-pub"?: string;
  site?: string;
  task?: string;
  resource?: string;
  "max-actions"?: string;
  duration?: string;
  for?: string;
  chunk?: string;
  idp?: string;
  person?: string;
  "principal-pub"?: string;
  "person-attestation"?: string;
  force?: boolean;
  profile?: string;
}

export function readProfile(value: string | undefined): "v0" | "v1" {
  if (value === undefined || value === "" || value === "v0") return "v0";
  if (value === "v1") return "v1";
  throw new Error("--profile must be v0 or v1");
}

// C0, DEL, and C1 (U+0080 to U+009F). Compared by code point so the check does not put a control range in a regular expression.
export function assertPlain(flag: string, value: string | undefined): void {
  if (value === undefined) return;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) throw new Error(`${flag} contains a control character`);
  }
}

export function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** Read a JSON file. The error names the file and does not include its contents. */
export async function readJson(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw new Error(`${path.basename(file)}: could not read file`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${path.basename(file)}: file is not valid JSON`);
  }
}

export async function readJwk(file: string): Promise<JsonWebKey> {
  const parsed = await readJson(file);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file}: not a JWK`);
  return parsed as JsonWebKey;
}

export function readMaxActions(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new Error("--max-actions must be an integer greater than or equal to 1");
  }
  return Number(value);
}

export function requireDuration(flag: string, value: string | undefined): number {
  if (value === undefined || value === "") throw new Error(`${flag} requires a value`);
  const seconds = parseDuration(value);
  if (seconds === undefined || seconds < 1) throw new Error(`${flag} must use the form 30s, 30m, 2h, or 7d`);
  return seconds;
}
