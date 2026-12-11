// 0.4.0 condition 33 (docs/features/0.4.0-security.md): static checks on the GitHub Actions workflows.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIR = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const workflows = readdirSync(DIR).filter((name) => /\.ya?ml$/.test(name));
const read = (name: string) => readFileSync(path.join(DIR, name), "utf8");

interface Line {
  indent: number;
  text: string;
}

// Lines without comments and blank lines. Enough for these files: no block scalars, no flow mappings that span lines.
function lines(yaml: string): Line[] {
  return yaml
    .split("\n")
    .map((raw) => raw.replace(/\s+#.*$/, "").replace(/^#.*$/, ""))
    .filter((raw) => raw.trim() !== "")
    .map((raw) => ({ indent: raw.length - raw.trimStart().length, text: raw.trim() }));
}

function usesValues(yaml: string): string[] {
  return lines(yaml)
    .map((line) => /^(?:-\s+)?uses:\s*(\S+)$/.exec(line.text)?.[1])
    .filter((value): value is string => value !== undefined)
    .map((value) => value.replace(/^["']|["']$/g, ""));
}

/** The lines nested under the top-level key `key`, or undefined when the key is absent. */
function topLevelBlock(yaml: string, key: string): string[] | undefined {
  const all = lines(yaml);
  const start = all.findIndex((line) => line.indent === 0 && line.text.startsWith(`${key}:`));
  if (start < 0) return undefined;
  // Flow form on one line: `key: { a: b, c: d }`.
  const inline = (all[start]?.text ?? "").slice(key.length + 1).trim();
  if (inline !== "")
    return inline
      .replace(/^\{|\}$/g, "")
      .split(",")
      .map((part) => part.trim().replace(/\s*:\s*/, ": "))
      .filter((part) => part !== "");
  const block: string[] = [];
  for (const line of all.slice(start + 1)) {
    if (line.indent === 0) break;
    block.push(line.text);
  }
  return block;
}

/** The lines of each step that uses `action`, from its `- ` line to the next step. */
function stepsUsing(yaml: string, action: string): string[][] {
  const all = lines(yaml);
  const steps: string[][] = [];
  all.forEach((line, index) => {
    if (!line.text.startsWith("- ")) return;
    const step = [line.text];
    for (const next of all.slice(index + 1)) {
      if (next.indent <= line.indent) break;
      step.push(next.text);
    }
    if (step.some((text) => new RegExp(`^(?:-\\s+)?uses:\\s*["']?${action}@`).test(text))) steps.push(step);
  });
  return steps;
}

describe("GitHub Actions workflows (condition 33)", () => {
  it("every action is pinned to a full commit hash", () => {
    expect(workflows).toContain("ci.yml");
    const unpinned: string[] = [];
    let seen = 0;
    for (const name of workflows) {
      for (const value of usesValues(read(name))) {
        seen += 1;
        // A local action (./path) has no ref to pin.
        if (value.startsWith("./")) continue;
        if (!/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(value)) unpinned.push(`${name}: ${value}`);
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(unpinned).toEqual([]);
  });

  it("ci.yml gives the token read access to contents and nothing else", () => {
    const yaml = read("ci.yml");
    expect(topLevelBlock(yaml, "permissions")).toEqual(["contents: read"]);
    // No job widens it.
    expect(lines(yaml).filter((line) => /:\s*write(-all)?$/.test(line.text))).toEqual([]);
  });

  it("ci.yml checks out without leaving the token in the git config", () => {
    const steps = stepsUsing(read("ci.yml"), "actions/checkout");
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) expect(step).toContain("persist-credentials: false");
  });
});
