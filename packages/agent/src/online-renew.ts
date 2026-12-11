import { type LeasePlan, nextRenewal, ONLINE_CONSTRAINT, openOnlineMandate, TaskMandateError } from "@task-mandate/core";

const SUPPORTED = [ONLINE_CONSTRAINT.state, ONLINE_CONSTRAINT.schema, ONLINE_CONSTRAINT.budget];

/**
 * Check profile, audience, and time before an online send.
 * This does not use the v0 `openMandate` path.
 */
export async function assertOnlineSendable(token: string, destination: string, now: Date, skewSec = 30): Promise<void> {
  const opened = await openOnlineMandate(token, SUPPORTED);
  if (!opened.ok) throw new TaskMandateError("INPUT_INVALID", "online mandate was rejected");
  let origin: string;
  try {
    origin = new URL(destination).origin;
  } catch {
    throw new TaskMandateError("INPUT_INVALID", "destination is not a URL");
  }
  if (opened.mandate.aud !== origin || new URL(destination).origin !== opened.mandate.aud) {
    throw new TaskMandateError("INPUT_INVALID", "audience does not match the destination");
  }
  const nowSec = Math.floor(now.getTime() / 1000);
  if (nowSec < opened.mandate.nbf - skewSec || nowSec >= opened.mandate.exp + skewSec || nowSec >= opened.mandate.tend + skewSec) {
    throw new TaskMandateError("INPUT_INVALID", "mandate is outside its time window");
  }
}

export type OnlineRenewal = { state: "issued"; mandate: string } | { state: "local-stop" | "not-started" | "waiting" | "finished" } | { state: "rejected"; code: string };

/**
 * Sign the next chunk, then register it. A failed registration is not an issued chunk.
 * `stopped` is the local `tm stop` flag. It does not revoke the site task.
 * Pass a function to have the flag read again after signing, so a stop during `sign` is not registered.
 */
export async function registerOnlineRenewal(input: {
  plan: LeasePlan;
  current?: { nbf: Date; exp: Date };
  stopped: boolean | (() => boolean | Promise<boolean>);
  now: Date;
  sign: (window: { nbf: Date; exp: Date }) => Promise<string>;
  register: (mandate: string) => Promise<{ ok: true } | { ok: false; code: string }>;
}): Promise<OnlineRenewal> {
  const isStopped = async (): Promise<boolean> => (typeof input.stopped === "function" ? (await input.stopped()) === true : input.stopped);
  const step = nextRenewal(input.plan, input.now, input.current, await isStopped());
  if (!step.issue) return { state: step.reason === "stopped" ? "local-stop" : step.reason };
  const mandate = await input.sign({ nbf: step.nbf, exp: step.exp });
  if (await isStopped()) return { state: "local-stop" };
  const registered = await input.register(mandate);
  if (!registered.ok) return { state: "rejected", code: registered.code };
  return { state: "issued", mandate };
}
