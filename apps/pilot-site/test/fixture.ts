import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindOwner, issueOnlineMandate, issuePersonAttestation, ONLINE_CONSTRAINT, ONLINE_TASK, type OnlineIssueInput, type OnlineVerifierConfig, openOnlineMandate, pairwiseId } from "@task-mandate/core";
import { signRequest } from "@task-mandate/node";
import type { Hono } from "hono";
import { createPilotApp } from "../src/app.js";
import { mintTestSession } from "../src/auth/test-auth.js";
import { openPilotStore, type PilotStore } from "../src/store/online-store.js";

export const SITE = "https://pilot.example";
export const AUTHORITY = "auth-pilot";
export const IDP = "https://idp.example";
export const NOW = new Date("2026-12-01T00:00:00Z");
// 32 characters or more: 0.4.0 treats a shorter secret as CONFIG_INVALID.
export const SESSION_SECRET = "synthetic-pilot-session-secret-value";
export const HANDLER_SECRET = "synthetic-pilot-handler-secret-value";
export const AUTH_SECRET = SESSION_SECRET;
export const PERSON_SECRET = "synthetic-person-binding";
const TASK_END = new Date(NOW.getTime() + 86_400_000);

export interface KeyPair {
  priv: JsonWebKey;
  pub: JsonWebKey;
}

export async function ed25519(): Promise<KeyPair> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

export function pub(key: KeyPair): JsonWebKey {
  return { kty: key.pub.kty, crv: key.pub.crv, x: key.pub.x };
}

export function reservationJson(operationId: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({ facility: "room-3", slot: "S1", seats: 1, ...over, operationId });
}

export interface World {
  app: Hono;
  store: PilotStore;
  config: OnlineVerifierConfig;
  agent: KeyPair;
  principal: KeyPair;
  idp: KeyPair;
  auditKey: KeyPair;
  filename: string;
  ownerSub: string;
  session: string;
  issuerSession: string;
  legacyHits: () => number;
  setNow(at: Date): void;
  now(): Date;
  issue(over?: Partial<OnlineIssueInput>): Promise<string>;
  sign(token: string, body: string, options?: { url?: string; agentKey?: JsonWebKey }): Promise<Request>;
  register(token: string, session?: string): Promise<Response>;
  chunk(taskRef: string, token: string, session?: string): Promise<Response>;
  reserve(request: Request, extra?: Headers): Promise<Response>;
  revoke(taskRef: string, session?: string): Promise<Response>;
  read(taskRef: string, session?: string): Promise<Response>;
  commit(receiptId: string): Promise<Response>;
  close(): void;
}

export async function createWorld(options?: { maxActions?: number; onePerPerson?: boolean; seats?: number }): Promise<World> {
  const filename = join(mkdtempSync(join(tmpdir(), "pilot-m1-")), "state.sqlite");
  let clock = NOW.getTime();
  const now = () => new Date(clock);
  const idp = await ed25519();
  const principal = await ed25519();
  const agent = await ed25519();
  const auditKey = await ed25519();
  const ownerSub = await pairwiseId(PERSON_SECRET, "person-1", SITE);
  const pa = await issuePersonAttestation({ idpKey: idp.priv, idpIssuer: IDP, secret: PERSON_SECRET, personId: "person-1", audience: SITE, principalPublicKey: principal.pub, durationSec: 86_400, now: NOW });
  const store = openPilotStore(filename, { now, clockSkewSec: 30, auditKey: auditKey.priv, origin: SITE, authorityId: AUTHORITY });
  store.seedSeats("room-3", "S1", options?.seats ?? 4);
  const config: OnlineVerifierConfig = { origin: SITE, authorityIds: [AUTHORITY], personIssuers: [{ iss: IDP, jwks: [pub(idp)] }], onePerPerson: options?.onePerPerson, clockSkewSec: 30 };
  let legacy = 0;
  const app = createPilotApp({
    origin: SITE,
    authorityId: AUTHORITY,
    store,
    handlerSecret: HANDLER_SECRET,
    sessionSecret: SESSION_SECRET,
    allowTestAuth: true,
    auditKey: auditKey.priv,
    personIssuers: config.personIssuers,
    now,
    onePerPerson: options?.onePerPerson,
    clockSkewSec: 30,
    onLegacy: () => {
      legacy += 1;
    },
  });
  const session = await mintTestSession(SESSION_SECRET, { kind: "owner", iss: IDP, sub: ownerSub });
  const issuerSession = await mintTestSession(SESSION_SECRET, { kind: "issuer", iss: IDP, aud: SITE });
  const maxActions = options?.maxActions ?? 3;

  function headers(token: string | undefined, extra?: HeadersInit): Headers {
    const out = new Headers(extra);
    if (token) out.set("authorization", `Bearer ${token}`);
    if (!out.has("origin")) out.set("origin", SITE);
    return out;
  }

  return {
    app,
    store,
    config,
    agent,
    principal,
    idp,
    auditKey,
    filename,
    ownerSub,
    session,
    issuerSession,
    legacyHits: () => legacy,
    setNow(at: Date) {
      clock = at.getTime();
    },
    now,
    issue(over: Partial<OnlineIssueInput> = {}) {
      return issueOnlineMandate({
        principalKey: principal.priv,
        agentPublicKey: agent.pub,
        audience: SITE,
        authorityId: AUTHORITY,
        task: { type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats: 1 } },
        limits: { maxActions },
        taskId: "task-1",
        taskBegin: NOW,
        taskEnd: TASK_END,
        personAttestation: pa,
        durationSec: 3600,
        now: now(),
        ...over,
      });
    },
    sign(token: string, body: string, signOptions?: { url?: string; agentKey?: JsonWebKey }) {
      const request = new Request(signOptions?.url ?? `${SITE}/pilot/v1/reservations`, { method: "POST", headers: { "content-type": "application/json" }, body });
      return signRequest(request, { mandate: token, agentKey: signOptions?.agentKey ?? agent.priv, now: now() });
    },
    async register(token: string, auth = session) {
      return app.request(`${SITE}/pilot/v1/tasks`, { method: "POST", headers: headers(auth, { "content-type": "application/json" }), body: JSON.stringify({ consent: true, mandate: token }) });
    },
    async chunk(taskRef: string, token: string, auth = session) {
      return app.request(`${SITE}/pilot/v1/tasks/${taskRef}/chunks`, { method: "POST", headers: headers(auth, { "content-type": "application/json" }), body: JSON.stringify({ mandate: token }) });
    },
    async reserve(request: Request, extra?: Headers) {
      if (extra) for (const [key, value] of extra) request.headers.set(key, value);
      return app.request(request);
    },
    async revoke(taskRef: string, auth = session) {
      return app.request(`${SITE}/pilot/v1/tasks/${taskRef}/revoke`, { method: "POST", headers: headers(auth), body: "{}" });
    },
    async read(taskRef: string, auth = session) {
      return app.request(`${SITE}/pilot/v1/tasks/${taskRef}`, { headers: headers(auth) });
    },
    async commit(receiptId: string) {
      return app.request(`${SITE}/pilot/v1/reservations/${receiptId}/commit`, { method: "POST", headers: { "x-pilot-handler": HANDLER_SECRET } });
    },
    close() {
      store.close();
    },
  };
}

/** Store admit for a signed pilot token. The HTTP verifier is not used. */
export async function admitDirect(world: World, token: string, operationId: string, contentHash = operationId) {
  const opened = await openOnlineMandate(token, [...CONSTRAINTS]);
  if (!opened.ok) throw new Error(opened.code);
  return world.store.admit({
    bound: bindOwner(opened.mandate, IDP, world.ownerSub),
    jti: opened.mandate.jti,
    tokenHash: opened.mandate.tokenHash,
    nonce: `direct-${operationId}-${crypto.randomUUID()}`,
    nonceTtlSec: 600,
    clockSkewSec: 30,
    facility: "room-3",
    slot: "S1",
    seats: 1,
    operationId,
    contentHash,
    onePerPerson: false,
    personKey: `${IDP}\u0000${world.ownerSub}`,
    taskSlotKey: opened.mandate.tid,
    minSwitchSec: 600,
  });
}

export async function taskRefOf(response: Response): Promise<string> {
  const body = (await response.json()) as { taskRef: string };
  return body.taskRef;
}

export const CONSTRAINTS = [ONLINE_CONSTRAINT.state, ONLINE_CONSTRAINT.schema, ONLINE_CONSTRAINT.budget] as const;
