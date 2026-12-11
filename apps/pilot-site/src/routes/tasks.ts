import { isRecord } from "@task-mandate/core/internal";
import type { Hono } from "hono";
import { openConsented } from "../gate.js";
import { originAllowed, pilotError, readJsonBody } from "../http.js";
import { currentActor, type PilotRuntime, rateBlocked } from "../runtime.js";

const DEFAULT_MAX_BODY_BYTES = 1_048_576;

export function mountTasks(app: Hono, runtime: PilotRuntime): void {
  app.post("/pilot/v1/tasks", async (c) => {
    const blocked = await rateBlocked(c, runtime);
    if (blocked) return blocked;
    if (!originAllowed(c.req.raw, runtime.config.origin)) return pilotError(c, "AUTH_REQUIRED");
    const actor = await currentActor(c, runtime);
    if (!actor) return pilotError(c, "AUTH_REQUIRED");
    const parsed = await readJsonBody(c.req.raw, runtime.config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
    if (!parsed.ok) return pilotError(c, parsed.code);
    const body = parsed.body;
    if (!isRecord(body) || body.consent !== true || typeof body.mandate !== "string") return pilotError(c, "REQUEST_INVALID");
    const opened = await openConsented(body.mandate, runtime.config, runtime.now());
    if (!opened.ok) return pilotError(c, opened.code);
    const registered = await runtime.store.registerTask({ actor, bound: opened.opened.bound });
    if (!registered.ok) return pilotError(c, registered.code);
    const status = registered.httpStatus === 200 ? 200 : 201;
    return c.json({ taskRef: registered.value.taskRef, generation: registered.value.generation, status: registered.value.status }, status);
  });

  app.get("/pilot/v1/tasks/:taskRef", async (c) => {
    const blocked = await rateBlocked(c, runtime);
    if (blocked) return blocked;
    const actor = await currentActor(c, runtime);
    if (!actor) return pilotError(c, "AUTH_REQUIRED");
    const viewed = await runtime.store.readTask({ actor, taskRef: c.req.param("taskRef") });
    if (!viewed.ok) return pilotError(c, viewed.code);
    const value = viewed.value;
    const bundle = runtime.store.readTaskAudit(value.taskRef, { origin: runtime.config.origin, authorityId: runtime.config.authorityIds[0] });
    if (!bundle.ok) return pilotError(c, bundle.code);
    return c.json({
      taskRef: value.taskRef,
      status: value.status,
      generation: value.generation,
      revokedAt: value.revokedAt,
      receipts: value.receipts.map((receipt) => ({ receiptId: receipt.receiptId, operationId: receipt.operationId, status: receipt.status, facility: receipt.facility, slot: receipt.slot, seats: receipt.seats })),
      audit: bundle.value.entries,
      proofs: bundle.value.proofs,
      treeHead: bundle.value.treeHead,
      auditPublicKey: bundle.value.publicKey,
      auditPublicKeys: runtime.store.auditPublicKeys(),
      auditKeys: runtime.store.auditKeys(),
    });
  });

  app.post("/pilot/v1/tasks/:taskRef/revoke", async (c) => {
    const blocked = await rateBlocked(c, runtime);
    if (blocked) return blocked;
    if (!originAllowed(c.req.raw, runtime.config.origin)) return pilotError(c, "AUTH_REQUIRED");
    const actor = await currentActor(c, runtime);
    if (!actor) return pilotError(c, "AUTH_REQUIRED");
    const revoked = await runtime.store.revokeTask({ actor, taskRef: c.req.param("taskRef") });
    if (!revoked.ok) return pilotError(c, revoked.code);
    return c.body(null, 204);
  });
}
