import type { RateLimiter } from "@task-mandate/core";
import type { Context } from "hono";

/** `cf-connecting-ip` when it is present and non-empty, otherwise `unknown`. */
export function defaultRateLimitKey(c: Context): string {
  const ip = c.req.header("cf-connecting-ip");
  return ip ? ip : "unknown";
}

/** Whether this request may spend signature and store work. A missing limiter allows it. */
export async function checkRateLimit(limiter: RateLimiter | undefined, keyFor: ((c: Context) => string) | undefined, c: Context, now: Date): Promise<boolean> {
  if (limiter === undefined) return true;
  return limiter.hit((keyFor ?? defaultRateLimitKey)(c), now);
}
