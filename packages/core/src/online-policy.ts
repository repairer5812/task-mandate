import type { OpenedOnline } from "./online-claims-types.js";
import type { OnlineBound, OnlineCode, ReservationBody } from "./online-types.js";
import { ONLINE_BODY, ONLINE_TASK } from "./profile.js";
import { isRecord } from "./util.js";

export function defaultConstraints(configured: readonly string[] | undefined, fallback: readonly string[]): readonly string[] {
  return configured ?? fallback;
}

/** One JSON parse of a reservation body. Extra fields are rejected. */
export function parseReservationBody(bytes: Uint8Array): { ok: true; body: ReservationBody } | { ok: false; code: "REQUEST_INVALID" } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, code: "REQUEST_INVALID" };
  }
  if (!isRecord(parsed)) return { ok: false, code: "REQUEST_INVALID" };
  const allowed = new Set<string>([ONLINE_BODY.facility, ONLINE_BODY.slot, ONLINE_BODY.seats, ONLINE_BODY.operationId]);
  if (Object.keys(parsed).some((key) => !allowed.has(key))) return { ok: false, code: "REQUEST_INVALID" };
  const facility = parsed[ONLINE_BODY.facility];
  const slot = parsed[ONLINE_BODY.slot];
  const seats = parsed[ONLINE_BODY.seats];
  const operationId = parsed[ONLINE_BODY.operationId];
  if (typeof facility !== "string" || facility === "" || typeof slot !== "string" || slot === "") return { ok: false, code: "REQUEST_INVALID" };
  if (typeof operationId !== "string" || operationId === "" || operationId.length > 128) return { ok: false, code: "REQUEST_INVALID" };
  if (typeof seats !== "number" || !Number.isSafeInteger(seats) || seats < 1 || seats > 1_000_000) return { ok: false, code: "REQUEST_INVALID" };
  return { ok: true, body: { facility, slot, seats, operationId } };
}

/** The signed task must name the same facility, slot, and seat count as the body. */
export function reservationAllowed(mandate: OpenedOnline, body: ReservationBody): OnlineCode | undefined {
  if (mandate.taskType !== ONLINE_TASK.reserve) return "TASK_NOT_ALLOWED";
  if (mandate.resource !== body.facility) return "TASK_NOT_ALLOWED";
  if (mandate.params[ONLINE_BODY.slot] !== body.slot) return "TASK_NOT_ALLOWED";
  if (mandate.params[ONLINE_BODY.seats] !== body.seats) return "TASK_NOT_ALLOWED";
  return undefined;
}

export function bindOwner(mandate: OpenedOnline, ownerIss: string, ownerSub: string): OnlineBound {
  return {
    authorityId: mandate.authorityId,
    aud: mandate.aud,
    iss: mandate.iss,
    sub: mandate.sub,
    tid: mandate.tid,
    agentKeyId: mandate.agentKeyId,
    principalThumb: mandate.principalThumb,
    taskType: mandate.taskType,
    resource: mandate.resource,
    params: mandate.params,
    maxActions: mandate.maxActions,
    tbeg: mandate.tbeg,
    tend: mandate.tend,
    ownerIss,
    ownerSub,
    constraints: mandate.constraints,
  };
}
