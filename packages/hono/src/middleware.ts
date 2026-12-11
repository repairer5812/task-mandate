import { assertVerifierConfig, type Decision, type RateLimiter, type RoutePolicy, type Store, TaskMandateError, type VerifierConfig } from "@task-mandate/core";
import { verifyRequest } from "@task-mandate/core/internal";
import type { Context, MiddlewareHandler } from "hono";
import { checkRateLimit } from "./rate-limit.js";

/** Middleware settings. `store` is required. `now` supplies the verifier clock. */
export interface MandateMiddlewareConfig extends VerifierConfig {
  store: Store;
  now?: () => Date;
  rateLimiter?: RateLimiter;
  rateLimitKey?: (c: Context) => string;
}

type AllowedMandate = Extract<Decision, { decision: "allow" }>;

/** Hono variables set after an allow decision. */
export interface MandateEnv {
  Variables: { mandate: AllowedMandate };
}

/** Challenge is 401, deny is 403, and a rate limit is 429. Refunds the action when the handler throws or returns 4xx or 5xx. A 3xx is a completed action. */
export function taskMandate(config: MandateMiddlewareConfig): (route?: RoutePolicy) => MiddlewareHandler<MandateEnv> {
  assertVerifierConfig(config);
  const store = (config as { store?: Store }).store;
  if (store === undefined) throw new TaskMandateError("STORE_REQUIRED", "store is required");
  const now = config.now ?? (() => new Date());
  return (route) => {
    const handler: MiddlewareHandler<MandateEnv> = async (c, next) => {
      const currentNow = now();
      if (!(await checkRateLimit(config.rateLimiter, config.rateLimitKey, c, currentNow))) {
        return c.json({ decision: "deny", code: "RATE_LIMITED", error: "rate-limited" }, 429);
      }
      const outcome = await verifyRequest(c.req.raw, config, route ?? {}, store, currentNow);
      if (outcome.decision !== "allow") return c.json(outcome, outcome.decision === "challenge" ? 401 : 403);
      const { actionConsumed: _actionConsumed, ...decision } = outcome;
      c.set("mandate", decision);
      try {
        await next();
      } catch (error) {
        await decision.refund();
        throw error;
      }
      // Hono may turn a handler error into an onError response, even a redirect. c.error marks that case.
      if (c.error !== undefined || c.res.status < 200 || c.res.status >= 400) await decision.refund();
    };
    return handler;
  };
}
