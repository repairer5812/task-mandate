import { ONLINE_ERROR_VERSION, type OnlineActor, type OnlineCode, onlineHttpStatus, PROFILE } from "@task-mandate/core";
import { readChunksWithin } from "@task-mandate/core/internal";
import type { ExternalActorResolver } from "@task-mandate/hono";
import type { Context } from "hono";
import { readTestSession } from "./auth/test-auth.js";
import { requestIdFor } from "./log.js";

export function pilotError(c: Context, code: OnlineCode) {
  return c.json({ version: ONLINE_ERROR_VERSION, code, request_id: requestIdFor(c.req.raw) }, onlineHttpStatus(code));
}

export function empty(c: Context, status: 204) {
  return c.body(null, status);
}

export function originAllowed(request: Request, origin: string): boolean {
  const presented = request.headers.get("origin");
  return presented === null || presented === origin;
}

/** Read and parse a JSON body without exceeding `maxBodyBytes`. */
export async function readJsonBody(request: Request, maxBodyBytes: number): Promise<{ ok: true; body: unknown } | { ok: false; code: "BODY_TOO_LARGE" | "REQUEST_INVALID" }> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const text = contentLength.trim();
    if (!/^\d+$/.test(text)) return { ok: false, code: "BODY_TOO_LARGE" };
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value > maxBodyBytes) return { ok: false, code: "BODY_TOO_LARGE" };
  }
  const stream = request.clone().body;
  if (!stream) return { ok: false, code: "REQUEST_INVALID" };
  const bytes = await readChunksWithin(stream.getReader(), maxBodyBytes);
  if (!bytes) return { ok: false, code: "BODY_TOO_LARGE" };
  try {
    return { ok: true, body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
  } catch {
    return { ok: false, code: "REQUEST_INVALID" };
  }
}

export interface ManagementAuth {
  allowTestAuth?: boolean;
  sessionSecret?: string;
  resolveActor?: ExternalActorResolver;
}

/** External actor first. Synthetic bearer sessions work only when the app turned test auth on. */
export async function managementActor(request: Request, options: ManagementAuth): Promise<OnlineActor | undefined> {
  const resolved = await options.resolveActor?.(request);
  if (resolved) return resolved;
  if (options.allowTestAuth === true && typeof options.sessionSecret === "string" && options.sessionSecret !== "") {
    const session = await readTestSession(options.sessionSecret, request.headers.get("authorization") ?? undefined);
    if (session) return session;
  }
  if (request.headers.get(PROFILE.header)) return { kind: "agent", keyId: "presented" };
  return undefined;
}
