import { type RateLimiter, TaskMandateError } from "@task-mandate/core";
import type { Context } from "hono";

export const DEFAULT_RATE_LIMIT = { limit: 200, windowSec: 60, maxKeys: 4096 } as const;

interface WindowRow {
  startMs: number;
  count: number;
}

function assertPositive(value: number, message: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new TaskMandateError("CONFIG_INVALID", message);
}

/** `cf-connecting-ip` when it is present and non-empty, otherwise `unknown`. */
export function defaultRateLimitKey(c: Context): string {
  const ip = c.req.header("cf-connecting-ip");
  return ip ? ip : "unknown";
}

/** Fixed-window limiter. The key map never exceeds `maxKeys`. A new key is refused when the map is full. */
export function memoryRateLimiter(options: { limit: number; windowSec: number; maxKeys: number }): RateLimiter {
  assertPositive(options.limit, "rate limit must be a positive integer");
  assertPositive(options.windowSec, "rate window must be a positive integer");
  assertPositive(options.maxKeys, "rate maxKeys must be a positive integer");
  const windowMs = options.windowSec * 1000;
  const rows = new Map<string, WindowRow>();
  return {
    async hit(key, now) {
      const nowMs = now.getTime();
      for (const [id, row] of rows) {
        if (nowMs - row.startMs >= windowMs) rows.delete(id);
      }
      const current = rows.get(key);
      if (current === undefined || nowMs - current.startMs >= windowMs) {
        if (current === undefined && rows.size >= options.maxKeys) return false;
        rows.set(key, { startMs: nowMs, count: 1 });
        return true;
      }
      current.count += 1;
      return current.count <= options.limit;
    },
  };
}
