import type { Hono } from "hono";
import { originAllowed, pilotError } from "../http.js";
import { currentActor, type PilotRuntime, rateBlocked } from "../runtime.js";

export function mountKeys(app: Hono, runtime: PilotRuntime): void {
  app.post("/pilot/v1/keys/:keyId/deactivate", async (c) => {
    const blocked = await rateBlocked(c, runtime);
    if (blocked) return blocked;
    if (!originAllowed(c.req.raw, runtime.config.origin)) return pilotError(c, "AUTH_REQUIRED");
    const actor = await currentActor(c, runtime);
    if (actor?.kind !== "issuer" || actor.aud !== runtime.config.origin) return pilotError(c, "AUTH_REQUIRED");
    if (!runtime.store.deactivateKeyForIssuer(actor.iss, c.req.param("keyId"))) return pilotError(c, "NOT_FOUND");
    return c.body(null, 204);
  });
}
