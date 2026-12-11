import { clientAddressKey, type RateLimiter } from "@task-mandate/core";
import type { Context } from "hono";

/**
 * `cf-connecting-ip` through `clientAddressKey`: IPv4 as is, IPv6 as its /64, `unknown` when absent.
 * Trust this header only behind Cloudflare. Elsewhere a client can set it, so pass your own `rateLimitKey`.
 */
export function defaultRateLimitKey(c: Context): string {
  return clientAddressKey(c.req.header("cf-connecting-ip"));
}

/** Whether this request may spend signature and store work. A missing limiter allows it. */
export async function checkRateLimit(limiter: RateLimiter | undefined, keyFor: ((c: Context) => string) | undefined, c: Context, now: Date): Promise<boolean> {
  if (limiter === undefined) return true;
  return limiter.hit((keyFor ?? defaultRateLimitKey)(c), now);
}
