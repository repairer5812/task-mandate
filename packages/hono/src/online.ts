import { assertOnlineConfig, ONLINE_ERROR_VERSION, type OnlineActor, type OnlineReceipt, type OnlineVerifierConfig, onlineHttpStatus, type RateLimiter, verifyOnlineRequest } from "@task-mandate/core";
import type { Context, MiddlewareHandler } from "hono";
import { checkRateLimit } from "./rate-limit.js";

/** Pilot middleware settings. A v0 store is rejected when the middleware is created. */
export interface OnlineMiddlewareConfig extends OnlineVerifierConfig {
  store: unknown;
  now?: () => Date;
  rateLimiter?: RateLimiter;
  rateLimitKey?: (c: Context) => string;
}

/** Resolves a management actor from the incoming request before an online handler runs. */
export type ExternalActorResolver = (request: Request) => Promise<OnlineActor | undefined>;

/** Hono variables after the pilot verifier admits a request. */
export interface OnlineEnv {
  Variables: { onlineReceipt: OnlineReceipt };
}

/**
 * Admit a pilot request. A handler error or a non-2xx response does not release the reservation.
 * The site commits or releases the receipt itself.
 */
export function taskMandateOnline(config: OnlineMiddlewareConfig): MiddlewareHandler<OnlineEnv> {
  const store: unknown = config.store;
  assertOnlineConfig(config, store);
  const now = config.now ?? (() => new Date());
  const handler: MiddlewareHandler<OnlineEnv> = async (c, next) => {
    const currentNow = now();
    if (!(await checkRateLimit(config.rateLimiter, config.rateLimitKey, c, currentNow))) {
      return c.json({ version: ONLINE_ERROR_VERSION, code: "RATE_LIMITED", request_id: crypto.randomUUID() }, onlineHttpStatus("RATE_LIMITED"));
    }
    const verdict = await verifyOnlineRequest(c.req.raw, config, store, currentNow);
    if (!verdict.ok) {
      return c.json({ version: ONLINE_ERROR_VERSION, code: verdict.code, request_id: crypto.randomUUID() }, onlineHttpStatus(verdict.code));
    }
    c.set("onlineReceipt", verdict.receipt);
    await next();
  };
  return handler;
}
