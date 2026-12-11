import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { canonicalJson, issueMandate, thumbprint } from "@task-mandate/core";
import { CIVIL_REVOKE_DOMAIN } from "@task-mandate/demo-site";
import { signRequest } from "@task-mandate/node";
import type { Env } from "../src/env";
import worker from "../src/index";
import type { MandateStore } from "../src/store";

export const ORIGIN = "http://127.0.0.1:8787";

export interface Pair {
  priv: JsonWebKey;
  pub: JsonWebKey;
}

export async function ed25519(): Promise<Pair> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

export function b64u(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export async function signRaw(priv: JsonWebKey, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("jwk", { kty: priv.kty, crv: priv.crv, x: priv.x, d: priv.d }, { name: "Ed25519" }, false, ["sign"]);
  return b64u(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(message))));
}

export function readClaims(token: string): Record<string, unknown> {
  const part = token.trim().split("~")[0]!.split(".")[1]!;
  const b64 = part.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
}

/** Calls the Worker with the test environment, optionally with some variables replaced. */
export async function callWith(vars: Partial<Env>, input: Request | string, init?: RequestInit): Promise<Response> {
  const request = typeof input === "string" ? new Request(input, init) : input;
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, { ...(env as unknown as Env), ...vars }, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

export function call(input: Request | string, init?: RequestInit): Promise<Response> {
  return callWith({}, input, init);
}

export async function resetAll(): Promise<void> {
  const response = await call(`${ORIGIN}/reset`, { method: "POST", headers: { "x-reset-token": "test-reset" } });
  if (response.status !== 200) throw new Error(`reset failed with ${response.status}`);
}

export interface ApplyMandateOptions {
  service?: string;
  maxActions?: number;
  durationSec?: number;
  personAttestation?: string;
  profile?: "v0" | "v1";
}

/** A mandate for POST /civil/apply. Profile v1 by default, with the task id, begin, and end the deployed desk needs. */
export function applyMandate(principal: Pair, agent: Pair, options: ApplyMandateOptions = {}): Promise<string> {
  const now = new Date();
  const durationSec = options.durationSec ?? 600;
  const base = { principalKey: principal.priv, agentPublicKey: agent.pub, audience: ORIGIN, task: { type: "apply", resource: options.service ?? "basic-pension" }, limits: { maxActions: options.maxActions ?? 1 }, durationSec, now, ...(options.personAttestation ? { personAttestation: options.personAttestation } : {}) };
  if (options.profile === "v0") return issueMandate(base);
  return issueMandate({ ...base, profile: "v1", taskId: crypto.randomUUID(), taskBegin: now, taskEnd: new Date((Math.floor(now.getTime() / 1000) + durationSec) * 1000) });
}

export async function signedApply(vars: Partial<Env>, mandate: string, agentPriv: JsonWebKey, ip: string, body: unknown = { service: "basic-pension" }): Promise<Response> {
  const request = await signRequest(new Request(`${ORIGIN}/civil/apply`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body) }), { mandate, agentKey: agentPriv });
  return callWith(vars, request);
}

/** Variables shaped like the deployment: a person attestation is required and a mock issuer signs it. */
export async function personEnv(extra: Partial<Env> = {}): Promise<Partial<Env>> {
  const idp = await ed25519();
  const iss = "https://idp.sim.test";
  return { REQUIRE_PERSON: "true", ONE_PER_PERSON: "true", MAX_TASK_SEC: "86400", PERSON_ISSUERS: JSON.stringify([{ iss, jwks: [{ kty: "OKP", crv: "Ed25519", x: idp.pub.x }] }]), SIM_IDP_JWK: JSON.stringify({ iss, secret: "test-pairwise-secret", jwk: idp.priv }), ...extra };
}

export function attest(vars: Partial<Env>, principalPub: JsonWebKey, ip: string): Promise<Response> {
  return callWith(vars, `${ORIGIN}/sim/attest`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify({ principalPublicKey: { kty: principalPub.kty, crv: principalPub.crv, x: principalPub.x } }) });
}

export async function attestedMandate(vars: Partial<Env>, ip: string, options: ApplyMandateOptions = {}): Promise<{ principal: Pair; agent: Pair; mandate: string; attestation: string }> {
  const principal = await ed25519();
  const agent = await ed25519();
  const response = await attest(vars, principal.pub, ip);
  if (response.status !== 200) throw new Error(`attest failed with ${response.status}`);
  const { attestation } = (await response.json()) as { attestation: string };
  const mandate = await applyMandate(principal, agent, { durationSec: 590, ...options, personAttestation: attestation });
  return { principal, agent, mandate, attestation };
}

export async function issuerOf(pub: JsonWebKey): Promise<string> {
  return `urn:jwk-thumbprint:sha-256:${await thumbprint(pub)}`;
}

/** A token only `signer` signed. The verifier refuses it, but /civil/revoke reads its claims. */
export async function selfSignedToken(signer: Pair, claims: Record<string, unknown>): Promise<string> {
  const encode = (value: unknown) => b64u(new TextEncoder().encode(JSON.stringify(value)));
  const head = encode({ alg: "EdDSA", typ: "dc+sd-jwt", jwk: { kty: "OKP", crv: "Ed25519", x: signer.pub.x } });
  const body = encode(claims);
  return `${head}.${body}.${await signRaw(signer.priv, `${head}.${body}`)}~`;
}

export async function revoke(vars: Partial<Env>, mandate: string, signer: Pair, principalIss: string, taskId: string, ip: string): Promise<Response> {
  const at = Math.floor(Date.now() / 1000);
  const signature = await signRaw(signer.priv, CIVIL_REVOKE_DOMAIN + canonicalJson({ aud: ORIGIN, principal: principalIss, taskId, at }));
  return callWith(vars, `${ORIGIN}/civil/revoke`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify({ mandate, signature, at }) });
}

export function civilLogStub(): DurableObjectStub<MandateStore> {
  return env.MANDATE_STORE.get(env.MANDATE_STORE.idFromName("civil-log"));
}

interface Cursor {
  rowsRead: number;
  rowsWritten: number;
}

/** SQLite rows one store call reads and writes, from the cursor counters Cloudflare bills on. */
export function meterRows(run: (store: MandateStore) => Promise<unknown>): Promise<{ read: number; written: number }> {
  return runInDurableObject(civilLogStub(), async (instance: MandateStore, state) => {
    const sql = state.storage.sql as unknown as { exec: (query: string, ...bindings: unknown[]) => Cursor };
    const original = sql.exec.bind(sql);
    const cursors: Cursor[] = [];
    sql.exec = (query, ...bindings) => {
      const cursor = original(query, ...bindings);
      cursors.push(cursor);
      return cursor;
    };
    try {
      await run(instance);
    } finally {
      Reflect.deleteProperty(sql, "exec");
    }
    return { read: cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0), written: cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0) };
  });
}
