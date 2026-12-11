import { canonicalJson, verifyAuditConsistency, verifyReceiptProof, verifySignedTreeHead } from "/js/task-mandate.js";
import { REASON_MAP } from "./constants.js";

const REVOKE_DOMAIN = "task-mandate-demo-revoke-v1\n";

let prevTreeHead = null;
let latestAudit = null;

function byId(id) {
  return document.getElementById(id);
}

function readPayload(mandate) {
  const jwt = String(mandate).trim().split("~")[0];
  const part = jwt.split(".")[1];
  if (!part) throw new Error("위임장 형식이 올바르지 않습니다");
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  return JSON.parse(atob(padded));
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function signEd25519(jwk, message) {
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, d: jwk.d }, { name: "Ed25519" }, false, ["sign"]);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(message)));
  return bytesToBase64Url(raw);
}

function setBadge(id, ok) {
  const el = byId(id);
  if (!el) return;
  el.classList.toggle("is-ok", ok === true);
  el.classList.toggle("is-bad", ok === false);
}

function renderAudit(audit, flags) {
  latestAudit = audit;
  const box = byId("audit-box");
  if (box) box.hidden = false;
  setBadge("audit-sig-status", flags.signature);
  setBadge("audit-inc-status", flags.inclusion);
  setBadge("audit-cons-status", flags.consistency);
  const raw = byId("audit-raw");
  if (raw) raw.textContent = JSON.stringify(audit, null, 2);
  const tamper = byId("audit-tamper-status");
  if (tamper) tamper.textContent = "";
}

export function resetAuditBox() {
  latestAudit = null;
  const box = byId("audit-box");
  if (box) box.hidden = true;
  const raw = byId("audit-raw");
  if (raw) raw.textContent = "";
  const tamper = byId("audit-tamper-status");
  if (tamper) tamper.textContent = "";
  setBadge("audit-sig-status", null);
  setBadge("audit-inc-status", null);
  setBadge("audit-cons-status", null);
}

export async function snapshotAuditHead() {
  try {
    const res = await fetch("/civil/audit/head", { cache: "no-store", signal: AbortSignal.timeout(4000) });
    if (!res.ok) return;
    const data = await res.json();
    if (!data?.treeHead || !(await verifySignedTreeHead(data.treeHead, data.publicKey))) return;
    if (prevTreeHead && (prevTreeHead.keyId !== data.treeHead.keyId || data.treeHead.treeSize < prevTreeHead.treeSize)) {
      prevTreeHead = data.treeHead;
      return;
    }
    prevTreeHead = data.treeHead;
  } catch {
    // Keep the last signed head when the monitor is briefly unreachable.
  }
}

async function checkConsistency(audit) {
  const nextHead = audit?.treeHead;
  if (!prevTreeHead || !nextHead) return false;
  if (prevTreeHead.keyId !== nextHead.keyId || nextHead.treeSize < prevTreeHead.treeSize) {
    prevTreeHead = null;
    return false;
  }
  const from = prevTreeHead.treeSize;
  const to = nextHead.treeSize;
  const res = await fetch(`/civil/audit/consistency?from=${String(from)}&to=${String(to)}`, { cache: "no-store", signal: AbortSignal.timeout(4000) });
  if (!res.ok) return false;
  const cons = await res.json();
  const ok = await verifyAuditConsistency(prevTreeHead, cons.treeHead, cons.proof, audit.publicKey);
  if (ok && cons.treeHead) prevTreeHead = cons.treeHead;
  return ok === true;
}

async function inspect(audit) {
  const proofOk = await verifyReceiptProof(audit, audit.publicKey);
  let consistency = false;
  try {
    consistency = await checkConsistency(audit);
  } catch {
    consistency = false;
  }
  renderAudit(audit, { signature: proofOk, inclusion: proofOk, consistency });
  return proofOk === true && consistency === true;
}

export async function verifyAndRenderApplyAudit(audit) {
  if (!audit) return false;
  return inspect(audit);
}

export async function signRevocation(mandate, principalPrivJwk, origin) {
  await snapshotAuditHead();
  const payload = readPayload(mandate);
  const at = Math.floor(Date.now() / 1000);
  const taskId = payload.tid ?? payload.jti;
  const message = REVOKE_DOMAIN + canonicalJson({ aud: origin, principal: payload.iss, taskId, at });
  const signature = await signEd25519(principalPrivJwk, message);
  const res = await fetch("/civil/revoke", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mandate, signature, at }), cache: "no-store", signal: AbortSignal.timeout(8000) });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok || !body?.audit) {
    const reason = body && typeof body.error === "string" ? body.error : String(res.status);
    throw new Error(`철회 요청이 거절되었습니다 (${REASON_MAP.get(reason) || reason})`);
  }
  await inspect(body.audit);
  return body;
}

function flipLast(value) {
  const last = value.slice(-1);
  return value.slice(0, -1) + (last === "A" ? "B" : "A");
}

function mutateBody(body) {
  if (typeof body.receiptId === "string" && body.receiptId.length > 0) body.receiptId = flipLast(body.receiptId);
  else if (typeof body.taskRef === "string" && body.taskRef.length > 0) body.taskRef = flipLast(body.taskRef);
  else body.at = Number(body.at) + 1;
}

export async function tamperAndVerify() {
  const status = byId("audit-tamper-status");
  if (!latestAudit?.entry?.body) {
    if (status) status.textContent = "확인할 증명이 없습니다";
    return;
  }
  const cloned = structuredClone(latestAudit);
  mutateBody(cloned.entry.body);
  const ok = await verifyReceiptProof(cloned, cloned.publicKey);
  if (status) status.textContent = ok ? "검증이 통과했습니다" : "변조 탐지됨: 검증 실패";
}

export function bindTamperButton() {
  const btn = byId("tamper-audit-btn");
  if (!btn || btn.dataset.bound === "1") return;
  btn.dataset.bound = "1";
  btn.addEventListener("click", () => {
    tamperAndVerify().catch(() => {
      const status = byId("audit-tamper-status");
      if (status) status.textContent = "변조 탐지됨: 검증 실패";
    });
  });
}
