import { uint8ArrayToBase64Url } from "@sd-jwt/core";
import type { OnlineBound, ReservationBody } from "./online-types.js";
import { ONLINE_BODY } from "./profile.js";

/** Stable JSON for objects. Key order does not change the result. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export async function sha256Url(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return uint8ArrayToBase64Url(hash);
}

/** Hash of the mandate bytes the site registered. Callers trim once, here. */
export async function onlineTokenHash(token: string): Promise<string> {
  return sha256Url(token.trim());
}

export function canonicalConstraints(values: readonly string[]): string {
  return canonicalJson([...values].sort());
}

export function sameParams(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

export function sameBound(left: OnlineBound, right: OnlineBound): boolean {
  return (
    left.authorityId === right.authorityId &&
    left.aud === right.aud &&
    left.iss === right.iss &&
    left.sub === right.sub &&
    left.tid === right.tid &&
    left.agentKeyId === right.agentKeyId &&
    left.principalThumb === right.principalThumb &&
    left.taskType === right.taskType &&
    left.resource === right.resource &&
    left.maxActions === right.maxActions &&
    left.tbeg === right.tbeg &&
    left.tend === right.tend &&
    left.ownerIss === right.ownerIss &&
    left.ownerSub === right.ownerSub &&
    sameParams(left.params, right.params) &&
    canonicalConstraints(left.constraints) === canonicalConstraints(right.constraints)
  );
}

/** Content identity for one reservation attempt. */
export function reservationCanonical(body: ReservationBody): string {
  return canonicalJson({ [ONLINE_BODY.facility]: body.facility, [ONLINE_BODY.operationId]: body.operationId, [ONLINE_BODY.seats]: body.seats, [ONLINE_BODY.slot]: body.slot });
}

export function reservationContentHash(body: ReservationBody): Promise<string> {
  return sha256Url(reservationCanonical(body));
}

/** Ids the store uses for principal, agent, and account binding rows. */
export function onlineKeyIds(bound: Pick<OnlineBound, "principalThumb" | "agentKeyId" | "ownerIss" | "ownerSub">): { principal: string; agent: string; binding: string } {
  return { principal: JSON.stringify(["principal", bound.principalThumb]), agent: JSON.stringify(["agent", bound.agentKeyId]), binding: JSON.stringify(["binding", bound.ownerIss, bound.ownerSub, bound.principalThumb]) };
}
