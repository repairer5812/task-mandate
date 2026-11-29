import { isRecord } from "@task-mandate/core/internal";
import type { Hono } from "hono";
import { openConsented } from "../gate.js";
import { originAllowed, pilotError, readJsonBody } from "../http.js";
import { currentActor, type PilotRuntime, rateBlocked } from "../runtime.js";

const DEFAULT_MAX_BODY_BYTES = 1_048_576;

export function mountChunks(app: Hono, runtime: PilotRuntime): void {
  app.post("/pilot/v1/tasks/:taskRef/chunks", async (c) => {
    const blocked = await rateBlocked(c, runtime);
    if (blocked) return blocked;
    if (!originAllowed(c.req.raw, runtime.config.origin)) return pilotError(c, "AUTH_REQUIRED");
    const actor = await currentActor(c, runtime);
    if (!actor) return pilotError(c, "AUTH_REQUIRED");
    const parsed = await readJsonBody(c.req.raw, runtime.config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
    if (!parsed.ok) return pilotError(c, parsed.code);
    const body = parsed.body;
    if (!isRecord(body) || typeof body.mandate !== "string") return pilotError(c, "REQUEST_INVALID");
    const opened = await openConsented(body.mandate, runtime.config, runtime.now());
    if (!opened.ok) return pilotError(c, opened.code);
    const registered = await runtime.store.registerChunk({ actor, taskRef: c.req.param("taskRef"), jti: opened.opened.jti, tokenHash: opened.opened.tokenHash, nbf: opened.opened.nbf, exp: opened.opened.exp, bound: opened.opened.bound });
    if (!registered.ok) return pilotError(c, registered.code);
    return c.body(null, 204);
  });
}
