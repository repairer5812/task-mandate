import type { Context } from "hono";

const requestIds = new WeakMap<Request, string>();

export function rememberRequestId(request: Request, requestId: string): void {
  requestIds.set(request, requestId);
}

export function requestIdFor(request: Request): string {
  return requestIds.get(request) ?? crypto.randomUUID();
}

export interface PilotLogEntry {
  requestId: string;
  method: string;
  path: string;
  status: number;
  code?: string;
}

/** Path only. Query strings can carry tokens. */
export function logPath(url: string): string {
  return new URL(url).pathname;
}

export async function logEntry(c: Context, requestId: string): Promise<PilotLogEntry> {
  let loggedId = requestId;
  let code: string | undefined;
  const type = c.res.headers.get("content-type") ?? "";
  if (type.includes("json")) {
    try {
      const body = (await c.res.clone().json()) as { code?: unknown; request_id?: unknown };
      if (typeof body.request_id === "string" && body.request_id !== "") loggedId = body.request_id;
      if (c.res.status >= 400 && typeof body.code === "string") code = body.code;
    } catch {
      // The body is not JSON.
    }
  }
  return { requestId: loggedId, method: c.req.method, path: logPath(c.req.url), status: c.res.status, ...(code !== undefined ? { code } : {}) };
}
