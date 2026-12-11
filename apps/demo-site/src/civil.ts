import { clientAddressKey, type PersonIssuer, type RoutePolicy } from "@task-mandate/core";
import type { MandateEnv } from "@task-mandate/node";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { readBodyWithin } from "./body-limit.js";
import { type CivilAudit, civilTaskRef, verifySignedCivilRevoke } from "./civil-audit.js";
import { CIVIL_SERVICES, findCivilService } from "./civil-data.js";
import type { CivilLimiter } from "./civil-limiter.js";
import type { CivilLog, CivilLogEntry } from "./civil-log.js";
import { newReceiptNo } from "./receipt.js";

const SERVICE_NAME_LIMIT = 64;
const TASK_LABEL_LIMIT = 64;
const REVOKE_BODY_LIMIT = 16384;

type MandateFor = (route?: RoutePolicy) => MiddlewareHandler<MandateEnv>;

function serviceName(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const service = (body as { service?: unknown }).service;
  if (typeof service !== "string" || service.length > SERVICE_NAME_LIMIT) return null;
  return service;
}

function serviceFromBytes(bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0) return null;
  try {
    return serviceName(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return null;
  }
}

function seconds(now: Date): number {
  return Math.floor(now.getTime() / 1000);
}

function strictInt(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function revokeFields(body: unknown): { mandate: string; signature: string; at: number } | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const record = body as { mandate?: unknown; signature?: unknown; at?: unknown };
  if (typeof record.mandate !== "string" || typeof record.signature !== "string" || typeof record.at !== "number" || !Number.isSafeInteger(record.at)) return undefined;
  return { mandate: record.mandate, signature: record.signature, at: record.at };
}

function taskLabel(c: Context<MandateEnv>): string | null {
  const decision = c.get("mandate");
  if (!decision) return null;
  const resource = decision.task.resource;
  const label = resource === undefined ? decision.task.type : `${decision.task.type}:${resource}`;
  return label.slice(0, TASK_LABEL_LIMIT);
}

async function responseCode(response: Response): Promise<string | null> {
  if (response.status >= 200 && response.status < 300) return null;
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const record = body as { code?: unknown; error?: unknown };
  if (typeof record.code === "string") return record.code;
  if (typeof record.error === "string") return record.error;
  return null;
}

export function mountCivil(app: Hono<MandateEnv>, opts: { mandate: MandateFor; origin: string; civilLog: CivilLog; civilAudit?: CivilAudit; civilLimiter?: CivilLimiter; personIssuers?: readonly PersonIssuer[]; requirePerson?: boolean; requireProfile?: "v1"; now: () => Date }): void {
  const peeked = new WeakMap<object, string | null>();

  app.get("/civil/services", (c) => c.json({ services: CIVIL_SERVICES.map((service) => ({ id: service.id, title: service.title })) }));
  app.get("/civil/log", async (c) => c.json({ entries: await opts.civilLog.recent() }, 200, { "cache-control": "no-store" }));
  app.get("/civil/audit/head", async (c) => {
    if (!opts.civilAudit) return c.json({ error: "unavailable" }, 503);
    return c.json(await opts.civilAudit.readHead(seconds(opts.now())), 200, { "cache-control": "no-store" });
  });
  app.get("/civil/audit/consistency", async (c) => {
    if (!opts.civilAudit) return c.json({ error: "unavailable" }, 503);
    const fromRaw = c.req.query("from");
    const from = strictInt(fromRaw);
    if (from === undefined) return c.json({ error: "bad-request" }, 400);
    const toRaw = c.req.query("to");
    const to = toRaw === undefined ? undefined : strictInt(toRaw);
    if (toRaw !== undefined && to === undefined) return c.json({ error: "bad-request" }, 400);
    const bundle = await opts.civilAudit.readConsistency(from, to, seconds(opts.now()));
    if (bundle === undefined) return c.json({ error: "bad-request" }, 400);
    return c.json(bundle, 200, { "cache-control": "no-store" });
  });

  // Leave the body for the digest check. The log uses only a clone read up to the cap.
  const writeLog = async (entry: CivilLogEntry): Promise<void> => {
    try {
      await opts.civilLog.append(entry);
    } catch (error) {
      console.error(error);
    }
  };
  app.post(
    "/civil/apply",
    async (c, next) => {
      // The rate limit runs before the body cap. Over the limit, do not log and stop here.
      if (opts.civilLimiter) {
        const allowed = await opts.civilLimiter.hit(clientAddressKey(c.req.raw.headers.get("cf-connecting-ip")), opts.now());
        if (!allowed) return c.json({ error: "rate-limited" }, 429);
      }
      const bytes = await readBodyWithin(c.req.raw);
      const tooLarge = bytes === undefined;
      if (bytes !== undefined) peeked.set(c.req.raw, serviceFromBytes(bytes));
      let status = 500;
      let code: string | null = null;
      try {
        if (tooLarge) {
          status = 413;
          code = "too-large";
          return c.json({ error: "too-large" }, 413);
        }
        await next();
        status = c.res.status;
        code = await responseCode(c.res);
      } finally {
        await writeLog({ at: opts.now().toISOString(), status, code, service: tooLarge ? null : (peeked.get(c.req.raw) ?? null), task: tooLarge ? null : taskLabel(c) });
      }
    },
    // A name of at most 64 UTF-16 code units is passed as requireTask.resource so a different service is rejected before the count.
    async (c, next) => {
      const service = peeked.get(c.req.raw);
      const route: RoutePolicy = typeof service === "string" ? { requireTask: { type: "apply", resource: service } } : { requireTask: { type: "apply" } };
      if (opts.requireProfile) route.requireProfile = opts.requireProfile;
      return opts.mandate(route)(c, next);
    },
    async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "bad-request" }, 400);
      }
      const service = serviceName(body);
      if (service === null) return c.json({ error: "bad-request" }, 400);
      // This comparison is a second check of the requireTask.resource passed to the middleware.
      if (c.get("mandate").task.resource !== service) return c.json({ decision: "deny", code: "TASK_NOT_ALLOWED" }, 403);
      const found = findCivilService(service);
      if (!found) return c.json({ error: "not-found" }, 404);
      if (!opts.civilAudit) return c.json({ ok: true, service, title: found.title, receiptNo: newReceiptNo() });
      const decision = c.get("mandate");
      const atSec = seconds(opts.now());
      const taskRef = await civilTaskRef(opts.origin, decision.principal, decision.taskId);
      if (await opts.civilAudit.isRevoked(taskRef)) {
        await decision.refund();
        return c.json({ decision: "deny", code: "REVOKED" }, 403);
      }
      const receiptNo = newReceiptNo();
      const applied = await opts.civilAudit.recordApplied({ taskRef, receiptNo, service, atSec });
      if (!applied.ok) {
        await decision.refund();
        return c.json({ decision: "deny", code: "REVOKED" }, 403);
      }
      return c.json({ ok: true, service, title: found.title, receiptNo, audit: applied.audit });
    },
  );

  // Revoke carries a person attestation, so the cap is 16384 bytes. This route is not written to the civil log.
  app.post("/civil/revoke", async (c) => {
    if (opts.civilLimiter) {
      const allowed = await opts.civilLimiter.hit(clientAddressKey(c.req.raw.headers.get("cf-connecting-ip")), opts.now());
      if (!allowed) return c.json({ error: "rate-limited" }, 429);
    }
    const bytes = await readBodyWithin(c.req.raw, REVOKE_BODY_LIMIT);
    if (bytes === undefined) return c.json({ error: "too-large" }, 413);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return c.json({ error: "bad-request" }, 400);
    }
    const fields = revokeFields(parsed);
    if (!fields) return c.json({ error: "bad-request" }, 400);
    if (!opts.civilAudit) return c.json({ error: "unavailable" }, 503);
    const verified = await verifySignedCivilRevoke({
      origin: opts.origin,
      mandate: fields.mandate,
      at: fields.at,
      signature: fields.signature,
      nowSec: seconds(opts.now()),
      ...(opts.personIssuers ? { personIssuers: opts.personIssuers } : {}),
      ...(opts.requirePerson !== undefined ? { requirePerson: opts.requirePerson } : {}),
    });
    if (!verified.ok) return c.json({ error: verified.error }, 403);
    const result = await opts.civilAudit.revokeTask({ taskRef: verified.taskRef, atSec: seconds(opts.now()) });
    return c.json({ ok: true, taskRef: verified.taskRef, status: "revoked", alreadyRevoked: result.alreadyRevoked, audit: result.audit }, 200);
  });
}
