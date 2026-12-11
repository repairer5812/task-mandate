import { setInterval } from "node:timers";
import { memoryStore, type OnlineVerifierConfig, type RateLimiter, TaskMandateError } from "@task-mandate/core";
import type { ExternalActorResolver } from "@task-mandate/hono";
import { taskMandate } from "@task-mandate/hono";
import type { Context } from "hono";
import { Hono } from "hono";
import { sameSecret } from "./auth/test-auth.js";
import { discoveryDocument } from "./discovery.js";
import { pilotError } from "./http.js";
import { logEntry, type PilotLogEntry, rememberRequestId } from "./log.js";
import { ownerPage } from "./page.js";
import { DEFAULT_RATE_LIMIT, defaultRateLimitKey, memoryRateLimiter } from "./rate-limit.js";
import { mountAudit } from "./routes/audit.js";
import { mountChunks } from "./routes/chunks.js";
import { mountKeys } from "./routes/keys.js";
import { mountReservations } from "./routes/reservations.js";
import { mountTasks } from "./routes/tasks.js";
import { type PilotRuntime, rateBlocked } from "./runtime.js";
import { createAuditSigner } from "./store/audit.js";
import type { PilotStore } from "./store/online-store.js";

export interface PilotAppOptions {
  origin: string;
  authorityId: string;
  store: PilotStore;
  handlerSecret: string;
  allowTestAuth?: boolean;
  sessionSecret?: string;
  resolveActor?: ExternalActorResolver;
  auditKey?: JsonWebKey;
  allowEphemeralAuditKey?: boolean;
  personIssuers: OnlineVerifierConfig["personIssuers"];
  now?: () => Date;
  onePerPerson?: boolean;
  clockSkewSec?: number;
  trustedIssuers?: readonly string[];
  /** Called when the isolated v0 route is entered. Online handlers do not call this. */
  onLegacy?: () => void;
  rateLimiter?: RateLimiter;
  rateLimitKey?: (c: Context) => string;
  onLog?: (entry: PilotLogEntry) => void;
  cleanupIntervalSec?: number;
}

const MIN_SECRET_CHARS = 32;

function assertSecret(value: string, message: string): void {
  if (value.length < MIN_SECRET_CHARS) throw new TaskMandateError("CONFIG_INVALID", message);
}

function assertPilotAppOptions(options: PilotAppOptions): void {
  if (typeof options.handlerSecret !== "string" || options.handlerSecret.length === 0) throw new TaskMandateError("CONFIG_INVALID", "handler secret is required");
  assertSecret(options.handlerSecret, "handler secret must be at least 32 characters");
  if (options.sessionSecret !== undefined) {
    if (typeof options.sessionSecret !== "string" || options.sessionSecret.length === 0) throw new TaskMandateError("CONFIG_INVALID", "session secret is empty");
    assertSecret(options.sessionSecret, "session secret must be at least 32 characters");
    if (sameSecret(options.sessionSecret, options.handlerSecret)) throw new TaskMandateError("CONFIG_INVALID", "session secret must differ from the handler secret");
  }
  if (options.allowTestAuth === true && options.sessionSecret === undefined) throw new TaskMandateError("CONFIG_INVALID", "session secret is required when test auth is enabled");
  if (options.store.ephemeralAuditKey !== false && options.allowEphemeralAuditKey !== true) throw new TaskMandateError("CONFIG_INVALID", "ephemeral audit key is not allowed");
  if (options.auditKey !== undefined) {
    const signer = createAuditSigner(options.auditKey);
    if (signer.keyId !== options.store.auditKeyId) throw new TaskMandateError("CONFIG_INVALID", "audit key does not match the store");
  }
  if (options.cleanupIntervalSec !== undefined && (!Number.isSafeInteger(options.cleanupIntervalSec) || options.cleanupIntervalSec < 1)) {
    throw new TaskMandateError("CONFIG_INVALID", "cleanupIntervalSec must be a positive integer");
  }
}

function cspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

export function createPilotApp(options: PilotAppOptions): Hono & { cleanup(nowSec?: number): void } {
  assertPilotAppOptions(options);
  const now = options.now ?? (() => new Date());
  const skew = options.clockSkewSec ?? 30;
  const config: OnlineVerifierConfig = { origin: options.origin, authorityIds: [options.authorityId], personIssuers: options.personIssuers, onePerPerson: options.onePerPerson, clockSkewSec: options.clockSkewSec, trustedIssuers: options.trustedIssuers };
  const runtime: PilotRuntime = {
    config,
    store: options.store,
    now,
    handlerSecret: options.handlerSecret,
    allowTestAuth: options.allowTestAuth === true,
    sessionSecret: options.sessionSecret,
    resolveActor: options.resolveActor,
    rateLimiter: options.rateLimiter ?? memoryRateLimiter(DEFAULT_RATE_LIMIT),
    rateLimitKey: options.rateLimitKey ?? defaultRateLimitKey,
  };
  const app = new Hono();
  // Any uncaught error means the site could not confirm state. Answer in the pilot error format and refuse the write.
  app.onError((_error, c) => pilotError(c, "STATUS_UNAVAILABLE"));
  app.use("*", async (c, next) => {
    const requestId = crypto.randomUUID();
    rememberRequestId(c.req.raw, requestId);
    await next();
    if (options.onLog) options.onLog(await logEntry(c, requestId));
  });
  app.get("/.well-known/task-mandate", (c) => c.json(discoveryDocument(options.origin, options.authorityId, options.store.auditPublicKeys(), options.store.auditKeys())));
  app.get("/pilot", (c) => {
    const nonce = cspNonce();
    c.header("Content-Security-Policy", `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`);
    c.header("Cache-Control", "no-store");
    return c.html(ownerPage(nonce));
  });
  mountTasks(app, runtime);
  mountChunks(app, runtime);
  mountReservations(app, runtime);
  mountAudit(app, runtime);
  mountKeys(app, runtime);
  const legacy = memoryStore({ now });
  app.post(
    "/v0/reserve",
    async (c, next) => {
      const blocked = await rateBlocked(c, runtime);
      if (blocked) return blocked;
      options.onLegacy?.();
      await next();
    },
    taskMandate({ origin: options.origin, store: legacy, now, personIssuers: options.personIssuers })(),
    async (c) => pilotError(c, "TASK_NOT_ALLOWED"),
  );
  const cleanup = (nowSec?: number) => {
    options.store.cleanup(skew, nowSec);
  };
  const timer = setInterval(
    () => {
      try {
        cleanup();
      } catch {
        // The store may already be closed.
      }
    },
    (options.cleanupIntervalSec ?? 60) * 1000,
  );
  timer.unref();
  return Object.assign(app, { cleanup });
}
