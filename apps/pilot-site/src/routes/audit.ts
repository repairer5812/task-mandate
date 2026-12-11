import type { Hono } from "hono";
import { pilotError } from "../http.js";
import { currentActor, type PilotRuntime, rateBlocked } from "../runtime.js";

function parseIndex(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function mountAudit(app: Hono, runtime: PilotRuntime): void {
  const meta = { origin: runtime.config.origin, authorityId: runtime.config.authorityIds[0] };

  app.get("/pilot/v1/audit/head", async (c) => {
    const blocked = await rateBlocked(c, runtime);
    if (blocked) return blocked;
    const res = runtime.store.readTreeHead(meta);
    if (!res.ok) return pilotError(c, res.code);
    return c.json({ ...res.value, auditPublicKeys: runtime.store.auditPublicKeys(), auditKeys: runtime.store.auditKeys() });
  });

  app.get("/pilot/v1/audit/consistency", async (c) => {
    const blocked = await rateBlocked(c, runtime);
    if (blocked) return blocked;
    const from = parseIndex(c.req.query("from"));
    const rawTo = c.req.query("to");
    const to = rawTo === undefined ? undefined : parseIndex(rawTo);
    if (from === undefined || (rawTo !== undefined && to === undefined)) return pilotError(c, "REQUEST_INVALID");
    const res = runtime.store.readConsistency(from, to, meta);
    if (!res.ok) return pilotError(c, res.code);
    return c.json({ ...res.value, auditPublicKeys: runtime.store.auditPublicKeys() });
  });

  app.get("/pilot/v1/audit/proof/:leafIndex", async (c) => {
    const blocked = await rateBlocked(c, runtime);
    if (blocked) return blocked;
    const actor = await currentActor(c, runtime);
    if (!actor) return pilotError(c, "AUTH_REQUIRED");
    const leafIndex = parseIndex(c.req.param("leafIndex"));
    if (leafIndex === undefined) return pilotError(c, "REQUEST_INVALID");
    const res = runtime.store.readLeafProof(actor, leafIndex);
    if (!res.ok) return pilotError(c, res.code);
    return c.json({ ...res.value, auditPublicKeys: runtime.store.auditPublicKeys() });
  });
}
