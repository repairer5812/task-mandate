import { clientAddressKey, type RateLimiter, TaskMandateError } from "@task-mandate/core";
import type { Context } from "hono";

export const DEFAULT_RATE_LIMIT = { limit: 200, windowSec: 60, maxKeys: 4096 } as const;

interface WindowRow {
  startMs: number;
  count: number;
}

function assertPositive(value: number, message: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new TaskMandateError("CONFIG_INVALID", message);
}

/** `clientAddressKey` of `cf-connecting-ip`. A missing address shares the `unknown` bucket. */
export function defaultRateLimitKey(c: Context): string {
  return clientAddressKey(c.req.header("cf-connecting-ip"));
}

/**
 * Fixed-window limiter. Named keys stay within `maxKeys`.
 * A key that arrives when the map is full shares one overflow window of `limit` hits.
 * A key that already has a window is not charged to that overflow.
 */
export function memoryRateLimiter(options: { limit: number; windowSec: number; maxKeys: number }): RateLimiter {
  assertPositive(options.limit, "rate limit must be a positive integer");
  assertPositive(options.windowSec, "rate window must be a positive integer");
  assertPositive(options.maxKeys, "rate maxKeys must be a positive integer");
  const windowMs = options.windowSec * 1000;
  const rows = new Map<string, WindowRow>();
  let overflow: WindowRow | undefined;
  return {
    async hit(key, now) {
      const nowMs = now.getTime();
      for (const [id, row] of rows) {
        if (nowMs - row.startMs >= windowMs) rows.delete(id);
      }
      if (overflow && nowMs - overflow.startMs >= windowMs) overflow = undefined;
      const current = rows.get(key);
      if (current) {
        current.count += 1;
        return current.count <= options.limit;
      }
      if (rows.size < options.maxKeys) {
        rows.set(key, { startMs: nowMs, count: 1 });
        return true;
      }
      if (!overflow) overflow = { startMs: nowMs, count: 0 };
      overflow.count += 1;
      return overflow.count <= options.limit;
    },
  };
}
