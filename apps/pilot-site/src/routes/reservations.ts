import { verifyOnlineRequest } from "@task-mandate/core";
import type { Hono } from "hono";
import { sameSecret } from "../auth/test-auth.js";
import { originAllowed, pilotError } from "../http.js";
import { type PilotRuntime, rateBlocked } from "../runtime.js";

export function mountReservations(app: Hono, runtime: PilotRuntime): void {
  // A confirmed or aborted receipt must carry its proof. If the proof cannot be read, answer 503: the receipt is
  // already stored, so a retry with the same operationId returns it with the proof and spends nothing.
  function commitBody(receipt: { receiptId: string; taskRef: string; status: string; generation: number }) {
    if (receipt.status !== "confirmed" && receipt.status !== "aborted") return { ok: true as const, body: receipt };
    const proof = runtime.store.readReceiptProof(receipt.receiptId, receipt.status);
    return proof.ok ? { ok: true as const, body: { ...receipt, proof: proof.value } } : { ok: false as const };
  }

  app.post("/pilot/v1/reservations", async (c) => {
    const blocked = await rateBlocked(c, runtime);
    if (blocked) return blocked;
    const verdict = await verifyOnlineRequest(c.req.raw, runtime.config, runtime.store, runtime.now());
    if (!verdict.ok) return pilotError(c, verdict.code);
    const defer = sameSecret(c.req.header("x-pilot-defer") ?? "", runtime.handlerSecret);
    let receipt = verdict.receipt;
    let status = verdict.httpStatus;
    if (!defer && verdict.receipt.status === "pending") {
      const committed = await runtime.store.commitReservation({ receiptId: verdict.receipt.receiptId });
      if (!committed.ok) return pilotError(c, committed.code);
      receipt = committed.value;
      status = committed.value.status === "confirmed" ? 200 : 202;
    }
    const answer = commitBody({ receiptId: receipt.receiptId, taskRef: receipt.taskRef, status: receipt.status, generation: receipt.generation });
    return answer.ok ? c.json(answer.body, status) : pilotError(c, "STATUS_UNAVAILABLE");
  });

  app.post("/pilot/v1/reservations/:receiptId/commit", async (c) => {
    const blocked = await rateBlocked(c, runtime);
    if (blocked) return blocked;
    if (!originAllowed(c.req.raw, runtime.config.origin)) return pilotError(c, "AUTH_REQUIRED");
    if (!sameSecret(c.req.header("x-pilot-handler") ?? "", runtime.handlerSecret)) return pilotError(c, "AUTH_REQUIRED");
    const committed = await runtime.store.commitReservation({ receiptId: c.req.param("receiptId") });
    if (!committed.ok) return pilotError(c, committed.code);
    const status = committed.value.status === "pending" ? 202 : 200;
    const answer = commitBody({ receiptId: committed.value.receiptId, taskRef: committed.value.taskRef, status: committed.value.status, generation: committed.value.generation });
    return answer.ok ? c.json(answer.body, status) : pilotError(c, "STATUS_UNAVAILABLE");
  });
}
