import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runInThisContext } from "node:vm";
import { type SignedReceiptProof, TaskMandateError } from "@task-mandate/core";
import { expect } from "vitest";
import { createPilotApp, type PilotAppOptions } from "../src/app.js";
import { ownerPage } from "../src/page.js";
import { AUTHORITY, HANDLER_SECRET, reservationJson, SESSION_SECRET, SITE, taskRefOf, type World } from "./fixture.js";

export function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), "pilot-p0-")), "state.sqlite");
}

export function throwsConfig(run: () => unknown): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TaskMandateError);
  expect((caught as TaskMandateError).code).toBe("CONFIG_INVALID");
}

export function countRows(filename: string, sql: string): number {
  const db = new DatabaseSync(filename);
  try {
    const row = db.prepare(sql).get() as { n: number | bigint } | undefined;
    return row ? Number(row.n) : 0;
  } finally {
    db.close();
  }
}

export function appOn(world: World, over: Partial<PilotAppOptions> = {}) {
  return createPilotApp({ origin: SITE, authorityId: AUTHORITY, store: world.store, handlerSecret: HANDLER_SECRET, sessionSecret: SESSION_SECRET, allowTestAuth: true, auditKey: world.auditKey.priv, personIssuers: world.config.personIssuers, now: world.now, clockSkewSec: 30, ...over });
}

export async function confirmed(world: World, operationId: string): Promise<{ taskRef: string; receiptId: string; proof: SignedReceiptProof }> {
  const token = await world.issue({ jti: `jti-${operationId}`, taskId: `task-${operationId}` });
  const taskRef = await taskRefOf(await world.register(token));
  expect((await world.chunk(taskRef, token)).status).toBe(204);
  const reserved = await world.reserve(await world.sign(token, reservationJson(operationId)));
  expect(reserved.status).toBe(200);
  const body = (await reserved.json()) as { receiptId: string; proof: SignedReceiptProof };
  return { taskRef, receiptId: body.receiptId, proof: body.proof };
}

interface OwnerNode {
  textContent: string;
  value: string;
  children: OwnerNode[];
  listeners: Record<string, Array<() => Promise<void> | void>>;
  classList: { toggle(name: string, on?: boolean): boolean };
  addEventListener(type: string, fn: () => Promise<void> | void): void;
  replaceChildren(): void;
  appendChild(child: OwnerNode): void;
}

function ownerNode(): OwnerNode {
  const node: OwnerNode = {
    textContent: "",
    value: "",
    children: [],
    listeners: {},
    classList: { toggle: () => true },
    addEventListener(type, fn) {
      const listeners = node.listeners[type] ?? [];
      node.listeners[type] = listeners;
      listeners.push(fn);
    },
    replaceChildren() {
      node.children = [];
    },
    appendChild(child) {
      node.children.push(child);
    },
  };
  return node;
}

export function installDocument(pageOrigin: string = SITE): { nodes: Map<string, OwnerNode>; restore: () => void } {
  const nodes = new Map<string, OwnerNode>();
  for (const id of ["live", "audit-status", "receipts", "session", "taskRef", "revoke", "lookup", "state-stop", "state-revoked", "state-confirmed", "state-unknown"]) nodes.set(id, ownerNode());
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  const scope = globalThis as unknown as { location?: { origin: string } };
  const previousLocation = scope.location;
  globalThis.document = {
    querySelector(selector: string) {
      return selector.startsWith("#") ? (nodes.get(selector.slice(1)) ?? null) : null;
    },
    createElement() {
      return ownerNode();
    },
  } as unknown as Document;
  // 0.4.0: the owner script compares the signed origin with `location.origin`.
  scope.location = { origin: pageOrigin };
  return {
    nodes,
    restore() {
      globalThis.document = previousDocument;
      globalThis.fetch = previousFetch;
      scope.location = previousLocation;
    },
  };
}

function ownerClientSource(): string {
  const html = ownerPage("test-nonce");
  const start = html.indexOf("<script");
  const open = html.indexOf(">", start);
  const close = html.lastIndexOf("</script>");
  if (start < 0 || open < 0 || close < 0) throw new Error("owner script missing");
  return html.slice(open + 1, close);
}

type FetchMode = "live" | "invalid" | "split" | "bad-proof";

export function startOwnerClient(app: World["app"], dom: { nodes: Map<string, OwnerNode> }, taskRef: string, session: string) {
  const real = async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const target = url.startsWith("http") ? url : `${SITE}${url}`;
    return app.request(target, { method: init?.method ?? "GET", headers, body: init?.body });
  };
  const state: { mode: FetchMode; consistencyHits: number } = { mode: "live", consistencyHits: 0 };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/audit/consistency")) state.consistencyHits += 1;
    if (state.mode === "invalid" && url.includes("/pilot/v1/tasks/")) return Response.json({ status: "active", receipts: [], audit: [], proofs: [] });
    if (state.mode === "split" && url.includes("/pilot/v1/tasks/")) {
      const response = await real(url, init);
      const body = (await response.json()) as { treeHead?: { rootHash?: string } };
      if (body.treeHead?.rootHash) body.treeHead.rootHash = body.treeHead.rootHash.slice(0, -1) + (body.treeHead.rootHash.endsWith("A") ? "B" : "A");
      return Response.json(body);
    }
    if (state.mode === "bad-proof" && url.includes("/audit/consistency")) {
      const response = await real(url, init);
      const body = (await response.json()) as { proof?: string[] };
      body.proof = ["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"];
      return Response.json(body);
    }
    return real(url, init);
  }) as typeof fetch;
  runInThisContext(`(function(){\n${ownerClientSource()}\n})()`);
  const task = dom.nodes.get("taskRef");
  const sess = dom.nodes.get("session");
  if (!task || !sess) throw new Error("owner fields missing");
  task.value = taskRef;
  sess.value = session;
  return {
    get mode() {
      return state.mode;
    },
    set mode(mode: FetchMode) {
      state.mode = mode;
    },
    get consistencyHits() {
      return state.consistencyHits;
    },
    status: () => dom.nodes.get("audit-status")?.textContent ?? "",
    live: () => dom.nodes.get("live")?.textContent ?? "",
    async lookup() {
      const button = dom.nodes.get("lookup");
      if (!button) throw new Error("lookup missing");
      for (const fn of button.listeners.click ?? []) await fn();
    },
  };
}
