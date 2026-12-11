import { describe, expect, it } from "vitest";
import { call, ORIGIN } from "./helpers";

const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g;

async function inlineHashes(html: string): Promise<string[]> {
  const hashes: string[] = [];
  for (const match of html.matchAll(INLINE_SCRIPT)) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1] ?? "")));
    let binary = "";
    for (const byte of digest) binary += String.fromCharCode(byte);
    hashes.push(`'sha256-${btoa(binary)}'`);
  }
  return hashes;
}

describe("security headers", () => {
  it("every kind of response carries the fixed headers", async () => {
    for (const path of ["/", "/civil", "/sim", "/civil/log", "/civil/audit/head", "/sim/app.js", "/js/task-mandate.js", "/robots.txt", "/no-such-page"]) {
      const response = await call(`${ORIGIN}${path}`);
      await response.arrayBuffer();
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(response.headers.get("x-frame-options"), path).toBe("DENY");
      expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      expect(response.headers.get("strict-transport-security"), path).toBe("max-age=31536000");
      expect(response.headers.get("x-robots-tag"), path).toBe("noindex, nofollow");
    }
  });

  it("each page allows exactly its own inline blocks by hash", async () => {
    for (const [path, inlineCount] of [
      ["/", 0],
      ["/civil", 1],
      ["/sim", 1],
    ] as const) {
      const response = await call(`${ORIGIN}${path}`);
      const html = await response.text();
      const csp = response.headers.get("content-security-policy") ?? "";
      const expected = await inlineHashes(html);
      expect(expected, path).toHaveLength(inlineCount);
      const scriptSrc = csp.split(";").find((part) => part.trim().startsWith("script-src")) ?? "";
      expect(scriptSrc.trim(), path).toBe(["script-src 'self'", ...expected].join(" "));
      expect(csp, path).toContain("default-src 'none'");
      expect(csp, path).toContain("frame-ancestors 'none'");
      expect(csp, path).toContain("connect-src 'self'");
      expect(csp, path).not.toContain("unsafe-eval");
      expect(scriptSrc, path).not.toContain("unsafe-inline");
    }
  });

  it("HEAD on a page keeps the policy and has no body", async () => {
    const head = await call(`${ORIGIN}/civil`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-security-policy")).toContain("script-src 'self' 'sha256-");
    expect(await head.text()).toBe("");
  });

  it("feeds and scripts carry no page policy", async () => {
    for (const path of ["/civil/log", "/sim/app.js"]) {
      const response = await call(`${ORIGIN}${path}`);
      await response.arrayBuffer();
      expect(response.headers.get("content-security-policy"), path).toBeNull();
    }
  });
});
