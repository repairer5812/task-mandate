// Shared helpers for the 0.4.0 pilot regression tests (docs/features/0.4.0-security.md, conditions 20 to 26).

import { runInThisContext } from "node:vm";
import { issueOnlineMandate, issuePersonAttestation, ONLINE_TASK, pairwiseId } from "@task-mandate/core";
import { signRequest } from "@task-mandate/node";
import { mintTestSession } from "../src/auth/test-auth.js";
import { ownerPage } from "../src/page.js";
import { AUTHORITY, ed25519, IDP, type KeyPair, NOW, PERSON_SECRET, SESSION_SECRET, SITE, type World } from "./fixture.js";
import { installDocument } from "./prod-hardening-helpers.js";

export interface Person {
  principal: KeyPair;
  agent: KeyPair;
  ownerSub: string;
  session: string;
  issue(taskId: string, jti: string, maxActions?: number): Promise<string>;
  sign(token: string, body: string): Promise<Request>;
}

/** A second person with their own principal key, agent key, attestation, and owner session. */
export async function person(world: World, personId: string): Promise<Person> {
  const principal = await ed25519();
  const agent = await ed25519();
  const ownerSub = await pairwiseId(PERSON_SECRET, personId, SITE);
  const pa = await issuePersonAttestation({ idpKey: world.idp.priv, idpIssuer: IDP, secret: PERSON_SECRET, personId, audience: SITE, principalPublicKey: principal.pub, durationSec: 86_400, now: NOW });
  const session = await mintTestSession(SESSION_SECRET, { kind: "owner", iss: IDP, sub: ownerSub });
  return {
    principal,
    agent,
    ownerSub,
    session,
    issue: (taskId, jti, maxActions = 3) =>
      issueOnlineMandate({
        principalKey: principal.priv,
        agentPublicKey: agent.pub,
        audience: SITE,
        authorityId: AUTHORITY,
        task: { type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats: 1 } },
        limits: { maxActions },
        taskId,
        taskBegin: NOW,
        taskEnd: new Date(NOW.getTime() + 86_400_000),
        personAttestation: pa,
        durationSec: 3600,
        now: NOW,
        jti,
      }),
    sign: (token, body) => signRequest(new Request(`${SITE}/pilot/v1/reservations`, { method: "POST", headers: { "content-type": "application/json" }, body }), { mandate: token, agentKey: agent.priv, now: world.now() }),
  };
}

/** Management headers for a bearer session. `extra` adds or replaces headers. */
export function mgmt(session: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${session}`, origin: SITE, "content-type": "application/json", ...extra };
}

/** Distinct IPv4 address number `n` inside 10.0.0.0/8. */
export function ipv4(n: number): string {
  return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
}

function ownerSource(): string {
  const html = ownerPage("n");
  const start = html.indexOf("<script");
  return html.slice(html.indexOf(">", start) + 1, html.lastIndexOf("</script>"));
}

export type Tamper = (body: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;

export interface OwnerScreen {
  live: string;
  audit: string;
  receipts: string[];
}

/**
 * Run the shipped owner script once against the real app and press "lookup".
 * `tamper` edits the task JSON on its way back. `pageOrigin` is what the script sees as `location.origin`.
 */
export async function ownerLookup(world: World, taskRef: string, tamper: Tamper = (body) => body, pageOrigin: string = SITE): Promise<OwnerScreen> {
  const dom = installDocument(pageOrigin);
  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const response = await world.app.request(url.startsWith("http") ? url : `${SITE}${url}`, { method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body });
      if (!url.includes("/pilot/v1/tasks/") || (init?.method ?? "GET") !== "GET" || !response.ok) return response;
      return Response.json(await tamper((await response.json()) as Record<string, unknown>));
    }) as typeof fetch;
    runInThisContext(`(function(){\n${ownerSource()}\n})()`);
    const node = (id: string) => {
      const found = dom.nodes.get(id);
      if (!found) throw new Error(`owner node ${id} is missing`);
      return found;
    };
    node("taskRef").value = taskRef;
    node("session").value = world.session;
    for (const fn of node("lookup").listeners.click ?? []) await fn();
    return { live: node("live").textContent, audit: node("audit-status").textContent, receipts: node("receipts").children.map((child) => child.textContent) };
  } finally {
    dom.restore();
  }
}
