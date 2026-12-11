import type { OnlineVerifierConfig, RateLimiter } from "@task-mandate/core";
import type { Context } from "hono";
import { type ManagementAuth, managementActor, pilotError } from "./http.js";
import type { PilotStore } from "./store/online-store.js";

export interface PilotRuntime extends ManagementAuth {
  config: OnlineVerifierConfig;
  store: PilotStore;
  now: () => Date;
  handlerSecret: string;
  rateLimiter: RateLimiter;
  rateLimitKey: (c: Context) => string;
}

/** Rate limit before signature checks, body reads, and store writes. Owner and issuer sessions are not charged to the address key. */
export async function rateBlocked(c: Context, runtime: PilotRuntime): Promise<Response | undefined> {
  const actor = await currentActor(c, runtime);
  if (actor && actor.kind !== "agent") return undefined;
  const allowed = await runtime.rateLimiter.hit(runtime.rateLimitKey(c), runtime.now());
  if (!allowed) return pilotError(c, "RATE_LIMITED");
  return undefined;
}

export function currentActor(c: Context, runtime: PilotRuntime): ReturnType<typeof managementActor> {
  return managementActor(c.req.raw, runtime);
}
