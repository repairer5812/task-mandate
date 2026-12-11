import type { Store } from "@task-mandate/core";
import { CIVIL_LIMIT, CIVIL_WINDOW_SEC, type CivilAudit, type CivilLimiter, type CivilLog, createApp, type SeatBook } from "@task-mandate/demo-site";
import { type ByteRangeResult, resolveByteRange } from "./byte-range";
import { loopbackOriginMismatch, readConfig } from "./config";
import type { Env } from "./env";
import { ROBOTS_TXT } from "./html";
import { tokenMatches } from "./secret";
import { simOptions } from "./sim-config";
import { MandateStore } from "./store";

export { MandateStore };

const ASSET_PATHS = new Set(["/favicon.ico", "/favicon.svg", "/apple-touch-icon.png", "/home.css", "/js/home-intro.js", "/js/task-mandate.js", "/js/civil-audit.js", "/vendor/three.module.min.js", "/vendor/three.LICENSE", "/vendor/pretendard.LICENSE"]);

function isStaticAsset(pathname: string): boolean {
  return ASSET_PATHS.has(pathname) || pathname.startsWith("/sim/") || pathname.startsWith("/media/") || pathname.startsWith("/vendor/pretendard/");
}

function isVideoAsset(pathname: string): boolean {
  return pathname.startsWith("/media/") && pathname.endsWith(".mp4");
}

function siteStub(env: Env): DurableObjectStub<MandateStore> {
  return env.MANDATE_STORE.get(env.MANDATE_STORE.idFromName("site"));
}

function civilLogStub(env: Env): DurableObjectStub<MandateStore> {
  return env.MANDATE_STORE.get(env.MANDATE_STORE.idFromName("civil-log"));
}

function storeFrom(stub: DurableObjectStub<MandateStore>): Store {
  return { claimNonce: (nonce, ttlSec) => stub.claimNonce(nonce, ttlSec), consumeAction: (key, max, ttlSec) => stub.consumeAction(key, max, ttlSec), refundAction: (key) => stub.refundAction(key), claimPersonSlot: (input) => stub.claimPersonSlot(input) };
}

function seatsFrom(stub: DurableObjectStub<MandateStore>): SeatBook {
  return { list: () => stub.listSeats(), take: (facility) => stub.takeSeat(facility), release: (facility) => stub.releaseSeat(facility) };
}

function civilLogFrom(stub: DurableObjectStub<MandateStore>): CivilLog {
  return { append: (entry) => stub.appendCivil(entry), recent: () => stub.recentCivil() };
}

function civilLimiterFrom(stub: DurableObjectStub<MandateStore>): CivilLimiter {
  return { hit: (key, now) => stub.hitCivil(key, now.getTime(), CIVIL_LIMIT, CIVIL_WINDOW_SEC) };
}

function civilAuditFrom(stub: DurableObjectStub<MandateStore>, origin: string): CivilAudit {
  return {
    isRevoked: (taskRef) => stub.isCivilRevoked(taskRef),
    recordApplied: (input) => stub.recordCivilApplied(origin, input),
    revokeTask: (input) => stub.revokeCivilTask(origin, input),
    readHead: (atSec) => stub.readCivilAuditHead(origin, atSec),
    readConsistency: (from, to, atSec) => stub.readCivilAuditConsistency(origin, from, to, atSec),
  };
}

async function assetPage(request: Request, env: Env, pathname: string): Promise<Response> {
  const asset = new URL(request.url);
  asset.pathname = pathname;
  asset.search = "";
  const page = await withPageCsp(await env.ASSETS.fetch(new Request(asset, { method: "GET" })));
  if (request.method !== "HEAD") return page;
  await page.body?.cancel();
  const headers = new Headers(page.headers);
  headers.delete("content-length");
  return new Response(null, { status: page.status, statusText: page.statusText, headers });
}

function withVideoHeaders(headers: Headers, size: number): Headers {
  const next = new Headers(headers);
  next.set("Accept-Ranges", "bytes");
  next.set("Content-Type", "video/mp4");
  next.set("Content-Length", String(size));
  next.set("X-Content-Type-Options", "nosniff");
  return next;
}

// Static assets answer Range with the whole file. Safari will not play a video unless the server returns 206.
async function videoAsset(request: Request, env: Env): Promise<Response> {
  const assetUrl = new URL(request.url);
  assetUrl.search = "";
  const asset = await env.ASSETS.fetch(new Request(assetUrl, { method: "GET" }));
  if (!asset.ok || !asset.body) return asset;
  // The asset binding may omit Content-Length. The body length is the size Safari needs in Content-Range.
  const bytes = new Uint8Array(await asset.arrayBuffer());
  const size = bytes.byteLength;
  const headers = withVideoHeaders(asset.headers, size);
  const decision: ByteRangeResult = resolveByteRange(request.headers.get("Range"), size);
  if (decision.kind === "unsatisfiable") {
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  if (decision.kind !== "partial") {
    if (request.method === "HEAD") return new Response(null, { status: 200, headers });
    return new Response(bytes, { status: 200, headers });
  }
  const slice = bytes.slice(decision.start, decision.end + 1);
  headers.set("Content-Range", `bytes ${decision.start}-${decision.end}/${size}`);
  headers.set("Content-Length", String(slice.byteLength));
  if (request.method === "HEAD") return new Response(null, { status: 206, headers });
  return new Response(slice, { status: 206, headers });
}

const CSP_REST = "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; media-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g;

// Inline blocks (the /civil script, the /sim import map) are allowed by hash. The hash is taken from the HTML being served,
// so editing a page cannot leave a stale hash behind.
async function withPageCsp(page: Response): Promise<Response> {
  if (!page.ok || !(page.headers.get("content-type") ?? "").includes("text/html")) return page;
  const html = await page.text();
  const hashes: string[] = [];
  for (const match of html.matchAll(INLINE_SCRIPT)) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1] ?? "")));
    let binary = "";
    for (const byte of digest) binary += String.fromCharCode(byte);
    hashes.push(`'sha256-${btoa(binary)}'`);
  }
  const headers = new Headers(page.headers);
  headers.delete("content-length");
  headers.set("Content-Security-Policy", `default-src 'none'; script-src 'self'${hashes.map((hash) => ` ${hash}`).join("")}; ${CSP_REST}`);
  return new Response(html, { status: page.status, statusText: page.statusText, headers });
}

function stamp(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Robots-Tag", "noindex, nofollow");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Strict-Transport-Security", "max-age=31536000");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function buildApp(env: Env) {
  const config = readConfig(env);
  const stub = siteStub(env);
  const civil = civilLogStub(env);
  const app = createApp({
    origin: config.origin,
    store: storeFrom(stub),
    seatBook: seatsFrom(stub),
    civilLog: civilLogFrom(civil),
    civilAudit: civilAuditFrom(civil, config.origin),
    civilLimiter: civilLimiterFrom(civil),
    // The deployed desk takes profile v1 only: a v1 mandate with limits must name its task id and task end.
    civilProfile: "v1",
    reserveLimiter: { hit: (key, now) => civil.hitCivil(key, now.getTime(), CIVIL_LIMIT, CIVIL_WINDOW_SEC) },
    sim: simOptions(env, civil),
    personIssuers: config.personIssuers,
    requirePerson: config.requirePerson,
    onePerPerson: config.onePerPerson,
    ...(config.minSwitchSec !== undefined ? { minSwitchSec: config.minSwitchSec } : {}),
    ...(config.maxLifetimeSec !== undefined ? { maxLifetimeSec: config.maxLifetimeSec } : {}),
    ...(config.maxTaskSec !== undefined ? { maxTaskSec: config.maxTaskSec } : {}),
  });
  app.get("/robots.txt", (c) => c.text(ROBOTS_TXT));
  return app;
}

async function reset(request: Request, env: Env): Promise<Response> {
  const secret = env.RESET_TOKEN ?? "";
  const provided = request.headers.get("x-reset-token") ?? "";
  if (secret === "" || !(await tokenMatches(provided, secret))) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  await siteStub(env).reset();
  await civilLogStub(env).reset();
  return Response.json({ ok: true });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (loopbackOriginMismatch(env.ORIGIN ?? "", url.hostname)) {
      return stamp(new Response("설정 오류", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } }));
    }
    try {
      if (request.method === "POST" && url.pathname === "/reset") return stamp(await reset(request, env));
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/civil") {
        return stamp(await assetPage(request, env, "/civil.html"));
      }
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/") {
        return stamp(await assetPage(request, env, "/home.html"));
      }
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/sim") {
        return stamp(await assetPage(request, env, "/sim.html"));
      }
      if ((request.method === "GET" || request.method === "HEAD") && isVideoAsset(url.pathname)) {
        return stamp(await videoAsset(request, env));
      }
      if (request.method === "GET" && isStaticAsset(url.pathname)) return stamp(await env.ASSETS.fetch(request));
      return stamp(await buildApp(env).fetch(request));
    } catch (error) {
      console.error(error instanceof Error ? error.message : "error");
      return stamp(Response.json({ error: "server-error" }, { status: 500 }));
    }
  },
} satisfies ExportedHandler<Env>;
