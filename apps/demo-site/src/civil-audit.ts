import {
  type AuditEntryBody,
  buildConsistencyProof,
  buildInclusionProof,
  canonicalJson,
  decodeMandateUnverified,
  merkleRoot,
  normalizePublicJwk,
  type PersonIssuer,
  type SignedAuditEntry,
  type SignedReceiptProof,
  type SignedTreeHead,
  signAuditEntry,
  signTreeHead,
  taskAuditGenesisHash,
  thumbprint,
} from "@task-mandate/core";
import { ED25519, isRecord, normalizePrivateJwk, verifyEd25519, verifyPersonAttestation } from "@task-mandate/core/internal";

export const CIVIL_AUTHORITY_ID = "demo-civil";
export const CIVIL_REVOKE_DOMAIN = "task-mandate-demo-revoke-v1\n";

export type CivilAuditProof = SignedReceiptProof & { publicKey: JsonWebKey };
export interface CivilAuditHead {
  treeHead: SignedTreeHead;
  publicKey: JsonWebKey;
}
export interface CivilAuditConsistency {
  from: number;
  to: number;
  proof: string[];
  treeHead: SignedTreeHead;
  publicKey: JsonWebKey;
}
export type CivilAppliedResult = { ok: true; audit: CivilAuditProof } | { ok: false; code: "REVOKED" };
export interface CivilRevokedResult {
  alreadyRevoked: boolean;
  audit: CivilAuditProof;
}

export interface CivilAudit {
  isRevoked(taskRef: string): Promise<boolean>;
  recordApplied(input: { taskRef: string; receiptNo: string; service: string; atSec: number }): Promise<CivilAppliedResult>;
  revokeTask(input: { taskRef: string; atSec: number }): Promise<CivilRevokedResult>;
  readHead(atSec: number): Promise<CivilAuditHead>;
  readConsistency(from: number, to: number | undefined, atSec: number): Promise<CivilAuditConsistency | undefined>;
}

type KeyPair = { priv: JsonWebKey; pub: JsonWebKey };
type Chain = { seq: number; prevHash: string; revoked?: SignedAuditEntry };

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export async function civilTaskRef(origin: string, principal: string, taskId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson({ aud: origin, principal, taskId }))));
  return base64Url(digest);
}

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

async function signatureOk(key: CryptoKey, message: string, signature: string): Promise<boolean> {
  try {
    return await verifyEd25519(key)(message, signature);
  } catch {
    return false;
  }
}

export async function verifySignedCivilRevoke(input: {
  origin: string;
  mandate: string;
  at: number;
  signature: string;
  nowSec: number;
  personIssuers?: readonly PersonIssuer[];
  requirePerson?: boolean;
}): Promise<{ ok: true; principal: string; subject: string; taskId: string; taskRef: string } | { ok: false; error: string }> {
  if (typeof input.mandate !== "string" || typeof input.signature !== "string" || !Number.isSafeInteger(input.at)) return fail("malformed");
  const decoded = decodeMandateUnverified(input.mandate);
  if (!decoded?.header || !decoded.payload) return fail("malformed");
  const { header, payload } = decoded;
  if (header.alg !== "EdDSA" || !isRecord(header.jwk)) return fail("malformed");
  let pubJwk: JsonWebKey;
  try {
    pubJwk = normalizePublicJwk(header.jwk as JsonWebKey);
  } catch {
    return fail("bad-key");
  }
  if (payload.aud !== input.origin) return fail("aud-mismatch");
  let expectedIss: string;
  try {
    expectedIss = `urn:jwk-thumbprint:sha-256:${await thumbprint(pubJwk)}`;
  } catch {
    return fail("bad-key");
  }
  if (payload.iss !== expectedIss) return fail("issuer-mismatch");
  const subject = text(payload.sub);
  if (!subject) return fail("malformed");
  if (payload.pa === undefined) {
    if (input.requirePerson === true) return fail("person-required");
    if (subject !== payload.iss) return fail("malformed");
  } else {
    // sub names the task owner in taskRef. Accept it only when a trusted attestation binds it to the signing key.
    if (typeof payload.pa !== "string" || typeof payload.exp !== "number") return fail("malformed");
    const person = await verifyPersonAttestation(payload.pa, { origin: input.origin, nowSec: input.nowSec, clockSkewSec: 30, issuers: input.personIssuers ?? [], mandateIss: String(payload.iss), mandateSub: subject, mandateExp: payload.exp });
    if (!person.ok) return fail("person-invalid");
  }
  const taskId = text(payload.tid ?? payload.jti);
  if (!taskId) return fail("malformed");
  const segments = input.mandate.trim().split("~")[0]?.split(".") ?? [];
  if (segments.length !== 3 || segments.some((part) => part.length === 0)) return fail("malformed");
  const [headerB64, payloadB64, sigB64] = segments;
  let pubKey: CryptoKey;
  try {
    pubKey = await crypto.subtle.importKey("jwk", pubJwk, ED25519, false, ["verify"]);
  } catch {
    return fail("mandate-sig-invalid");
  }
  if (!(await signatureOk(pubKey, `${headerB64}.${payloadB64}`, sigB64))) return fail("mandate-sig-invalid");
  if (Math.abs(input.nowSec - input.at) > 300) return fail("stale");
  const message = CIVIL_REVOKE_DOMAIN + canonicalJson({ aud: input.origin, principal: payload.iss, taskId, at: input.at });
  if (!(await signatureOk(pubKey, message, input.signature))) return fail("sig-invalid");
  // taskRef uses sub, matching verifyRequest's decision.principal (iss without a person attestation, attestation sub with one).
  const taskRef = await civilTaskRef(input.origin, subject, taskId);
  return { ok: true, principal: String(payload.iss), subject, taskId, taskRef };
}

function createQueue(): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return (job) => {
    const run = tail.then(job, job);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

export function memoryCivilAudit(options: { origin: string; keyPair?: KeyPair }): CivilAudit {
  const leaves: string[] = [];
  const tasks = new Map<string, Chain>();
  const revoked = new Set<string>();
  const enqueue = createQueue();
  let keyPromise: Promise<KeyPair> | undefined;

  function loadKey(): Promise<KeyPair> {
    keyPromise ??= (async () => {
      if (options.keyPair) return { priv: normalizePrivateJwk(options.keyPair.priv), pub: normalizePublicJwk(options.keyPair.pub) };
      const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
      const [priv, pub] = await Promise.all([crypto.subtle.exportKey("jwk", pair.privateKey), crypto.subtle.exportKey("jwk", pair.publicKey)]);
      return { priv: normalizePrivateJwk(priv), pub: normalizePublicJwk(pub) };
    })().catch((error: unknown) => {
      keyPromise = undefined;
      throw error;
    });
    return keyPromise;
  }

  async function prove(entry: SignedAuditEntry, atSec: number, key: KeyPair): Promise<CivilAuditProof> {
    const treeSize = leaves.length;
    const [rootHash, path] = await Promise.all([merkleRoot(leaves), buildInclusionProof(leaves, entry.body.leafIndex, treeSize)]);
    const treeHead = await signTreeHead({ version: 1, origin: options.origin, authorityId: CIVIL_AUTHORITY_ID, treeSize, rootHash, at: atSec }, key.priv);
    return { entry, inclusion: { leafIndex: entry.body.leafIndex, treeSize, path }, treeHead, publicKey: key.pub };
  }

  async function append(body: AuditEntryBody, atSec: number, markRevoked: boolean): Promise<CivilAuditProof> {
    const key = await loadKey();
    const entry = await signAuditEntry(body, key.priv);
    leaves.push(entry.leafHash);
    const next: Chain = { seq: body.taskSeq, prevHash: entry.leafHash };
    if (markRevoked) {
      next.revoked = entry;
      revoked.add(body.taskRef);
    }
    tasks.set(body.taskRef, next);
    return prove(entry, atSec, key);
  }

  async function bodyFor(taskRef: string, atSec: number, event: "reservation.confirmed" | "task.revoked", extra: Pick<AuditEntryBody, "receiptId" | "status" | "facility">): Promise<AuditEntryBody> {
    const current = tasks.get(taskRef);
    return {
      version: 1,
      leafIndex: leaves.length,
      taskRef,
      taskSeq: (current?.seq ?? 0) + 1,
      prevTaskHash: current?.prevHash ?? (await taskAuditGenesisHash(options.origin, CIVIL_AUTHORITY_ID, taskRef)),
      event,
      origin: options.origin,
      authorityId: CIVIL_AUTHORITY_ID,
      generation: event === "task.revoked" ? 2 : 1,
      at: atSec,
      ...extra,
    };
  }

  return {
    isRevoked(taskRef) {
      return Promise.resolve(revoked.has(taskRef));
    },
    recordApplied(input) {
      return enqueue(async () => {
        if (revoked.has(input.taskRef)) return { ok: false, code: "REVOKED" };
        const audit = await append(await bodyFor(input.taskRef, input.atSec, "reservation.confirmed", { receiptId: input.receiptNo, status: "confirmed", facility: input.service }), input.atSec, false);
        return { ok: true, audit };
      });
    },
    revokeTask(input) {
      return enqueue(async () => {
        const existing = tasks.get(input.taskRef)?.revoked;
        if (revoked.has(input.taskRef) && existing) return { alreadyRevoked: true, audit: await prove(existing, input.atSec, await loadKey()) };
        const audit = await append(await bodyFor(input.taskRef, input.atSec, "task.revoked", {}), input.atSec, true);
        return { alreadyRevoked: false, audit };
      });
    },
    async readHead(atSec) {
      const snapshot = leaves.slice();
      const key = await loadKey();
      const treeHead = await signTreeHead({ version: 1, origin: options.origin, authorityId: CIVIL_AUTHORITY_ID, treeSize: snapshot.length, rootHash: await merkleRoot(snapshot), at: atSec }, key.priv);
      return { treeHead, publicKey: key.pub };
    },
    async readConsistency(from, to, atSec) {
      if (!Number.isSafeInteger(from) || from < 0) return undefined;
      const size = leaves.length;
      const resolvedTo = to ?? size;
      if (!Number.isSafeInteger(resolvedTo) || resolvedTo < from || resolvedTo > size) return undefined;
      const slice = leaves.slice(0, resolvedTo);
      const key = await loadKey();
      const [rootHash, proof] = await Promise.all([merkleRoot(slice), buildConsistencyProof(slice, from, resolvedTo)]);
      const treeHead = await signTreeHead({ version: 1, origin: options.origin, authorityId: CIVIL_AUTHORITY_ID, treeSize: resolvedTo, rootHash, at: atSec }, key.priv);
      return { from, to: resolvedTo, proof, treeHead, publicKey: key.pub };
    },
  };
}
