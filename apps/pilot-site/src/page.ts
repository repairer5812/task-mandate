/** Browser audit client. Pins the first verified key set and refuses rollback or a later key. */
function ownerScript(): string {
  return `
const live = document.querySelector("#live");
const auditStatus = document.querySelector("#audit-status");
const marks = ["state-stop", "state-revoked", "state-confirmed", "state-unknown"];
let shownConfirmed = 0;
let pinnedKeys = null;
let lastTreeHead = null;
// Retirement points only grow: once a key is retired at a tree size, a later response cannot lift it.
// A response's points are kept only after that response verifies, so a rejected response changes nothing.
const retiredAt = {};
function mergedRetired(body) {
  const merged = { ...retiredAt };
  for (const key of Array.isArray(body.auditKeys) ? body.auditKeys : []) {
    if (!key || key.status !== "retired" || !Number.isSafeInteger(key.retiredAtTreeSize)) continue;
    const known = merged[key.keyId];
    merged[key.keyId] = known === undefined ? key.retiredAtTreeSize : Math.min(known, key.retiredAtTreeSize);
  }
  return merged;
}
// Lower a retirement point only. Two lookups that finish in any order leave the smallest point.
function keepRetired(retired) {
  for (const [keyId, limit] of Object.entries(retired)) retiredAt[keyId] = Math.min(retiredAt[keyId] ?? limit, limit);
}
function retiredUse(retired, keyId, position, isHead) {
  const limit = retired[keyId];
  if (limit === undefined) return false;
  return isHead ? position > limit : position >= limit;
}
const SUSPECT = "감사 키 변경 또는 트리 축소 의심";
function mark(id, on) {
  document.querySelector("#" + id).classList.toggle("on", on);
}
function showUnknown() {
  for (const id of marks) mark(id, id === "state-unknown");
  shownConfirmed = 0;
  document.querySelector("#receipts").replaceChildren();
  auditStatus.textContent = "";
  live.textContent = "결과 확인 필요";
}
function showCommitted(revoked) {
  if (!revoked && shownConfirmed < 1) { showUnknown(); return; }
  for (const id of marks) mark(id, false);
  mark("state-revoked", revoked);
  mark("state-confirmed", shownConfirmed > 0);
  if (revoked && shownConfirmed > 0) live.textContent = "철회 확정. 예약 확정 " + shownConfirmed + "건";
  else if (revoked) live.textContent = "철회 확정";
  else live.textContent = "예약 확정 " + shownConfirmed + "건";
}
function auth() {
  return { authorization: "Bearer " + document.querySelector("#session").value.trim(), "content-type": "application/json" };
}
function taskUrl() {
  return "/pilot/v1/tasks/" + encodeURIComponent(document.querySelector("#taskRef").value.trim());
}
function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}
function b64uToBytes(text) {
  const pad = text + "=".repeat((4 - (text.length % 4)) % 4);
  const bin = atob(pad.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}
function bytesToB64u(bytes) {
  const view = new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < view.length; i += 1) out += String.fromCharCode(view[i]);
  return btoa(out).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
}
async function sha256b64u(bytes) {
  return bytesToB64u(await crypto.subtle.digest("SHA-256", bytes));
}
async function nodeHash(left, right) {
  const lb = b64uToBytes(left);
  const rb = b64uToBytes(right);
  const buf = new Uint8Array(1 + lb.length + rb.length);
  buf[0] = 1;
  buf.set(lb, 1);
  buf.set(rb, 1 + lb.length);
  return sha256b64u(buf);
}
async function verifyPath(leafHash, leafIndex, treeSize, path, rootHash) {
  if (treeSize === 1) return path.length === 0 && leafHash === rootHash;
  if (path.length === 0) return false;
  let fn = leafIndex;
  let sn = treeSize - 1;
  let hash = leafHash;
  for (const sib of path) {
    if (sn === 0) return false;
    const goLeft = fn % 2 === 1 || fn === sn;
    hash = await nodeHash(goLeft ? sib : hash, goLeft ? hash : sib);
    if (goLeft) while (fn !== 0 && fn % 2 === 0) { fn = Math.floor(fn / 2); sn = Math.floor(sn / 2); }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && hash === rootHash;
}
async function verifyConsistency(firstSize, secondSize, firstRoot, secondRoot, proof) {
  if (!Array.isArray(proof)) return false;
  if (firstSize === secondSize) return proof.length === 0 && firstRoot === secondRoot;
  if (firstSize === 0) return proof.length === 0 && secondSize > 0;
  if (proof.length === 0) return false;
  let fn = firstSize - 1;
  let sn = secondSize - 1;
  while (fn % 2 === 1) { fn = Math.floor(fn / 2); sn = Math.floor(sn / 2); }
  let fr = fn === 0 ? firstRoot : proof[0];
  let sr = fr;
  for (let i = fn === 0 ? 0 : 1; i < proof.length; i += 1) {
    const node = proof[i];
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      fr = await nodeHash(node, fr);
      sr = await nodeHash(node, sr);
      while (fn !== 0 && fn % 2 === 0) { fn = Math.floor(fn / 2); sn = Math.floor(sn / 2); }
    } else sr = await nodeHash(sr, node);
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && fr === firstRoot && sr === secondRoot;
}
async function thumbOf(jwk) {
  const pub = { kty: "OKP", crv: "Ed25519", x: jwk.x };
  return sha256b64u(new TextEncoder().encode(canonical({ crv: pub.crv, kty: pub.kty, x: pub.x })));
}
async function materialize(jwks) {
  const out = [];
  for (const jwk of jwks) {
    if (!jwk || typeof jwk.x !== "string" || jwk.x === "") continue;
    const pub = { kty: "OKP", crv: "Ed25519", x: jwk.x };
    const keyId = await thumbOf(pub);
    const cryptoKey = await crypto.subtle.importKey("jwk", pub, { name: "Ed25519" }, false, ["verify"]);
    out.push({ keyId, x: pub.x, cryptoKey });
  }
  return out;
}
function presentedJwks(body) {
  if (Array.isArray(body.auditPublicKeys) && body.auditPublicKeys.length > 0) return body.auditPublicKeys;
  if (body.auditPublicKey) return [body.auditPublicKey];
  return [];
}
function findKey(keys, keyId) {
  if (!keys || typeof keyId !== "string") return undefined;
  for (const item of keys) if (item.keyId === keyId) return item;
  return undefined;
}
async function verifySth(head, keys) {
  const found = findKey(keys, head && head.keyId);
  if (!found) return false;
  const msg = new TextEncoder().encode("task-mandate-audit-sth-sig-v1\\n" + canonical({ at: head.at, authorityId: head.authorityId, origin: head.origin, rootHash: head.rootHash, treeSize: head.treeSize, version: head.version }));
  return crypto.subtle.verify("Ed25519", found.cryptoKey, b64uToBytes(head.signature), msg);
}
function confirmedText(count, treeSize, maxSteps) {
  return "감사 증명 확인됨 (" + count + "건 서명, 트리 " + treeSize + "건, 증명 최대 " + maxSteps + "단계)";
}
async function verifyBundle(body, keys, retired) {
  if (!body.treeHead || !Array.isArray(body.audit) || !Array.isArray(body.proofs) || body.audit.length === 0) return "감사 증명 불일치";
  if (!(await verifySth(body.treeHead, keys))) return "감사 증명 불일치";
  if (retiredUse(retired, body.treeHead.keyId, body.treeHead.treeSize, true)) return "감사 증명 불일치";
  const enc = new TextEncoder();
  let prev = await sha256b64u(enc.encode("task-mandate-audit-task-genesis-v1\\n" + canonical({ authorityId: body.treeHead.authorityId, origin: body.treeHead.origin, taskRef: body.taskRef })));
  let maxSteps = 0;
  for (let i = 0; i < body.audit.length; i += 1) {
    const entry = body.audit[i];
    const proof = body.proofs[i];
    const found = findKey(keys, entry.keyId);
    if (!proof || !found || entry.body.taskSeq !== i + 1 || entry.body.prevTaskHash !== prev) return "감사 증명 불일치";
    if (retiredUse(retired, entry.keyId, entry.body.leafIndex, false)) return "감사 증명 불일치";
    const pre = enc.encode("task-mandate-audit-v1\\n" + canonical(entry.body));
    const leafBuf = new Uint8Array(1 + pre.length);
    leafBuf[0] = 0;
    leafBuf.set(pre, 1);
    const leafHash = await sha256b64u(leafBuf);
    const sigOk = await crypto.subtle.verify("Ed25519", found.cryptoKey, b64uToBytes(entry.signature), enc.encode("task-mandate-audit-entry-sig-v1\\n" + leafHash));
    const incOk = proof.leafIndex === entry.body.leafIndex && proof.treeSize === body.treeHead.treeSize && (await verifyPath(leafHash, proof.leafIndex, proof.treeSize, proof.path, body.treeHead.rootHash));
    if (entry.leafHash !== leafHash || !sigOk || !incOk) return "감사 증명 불일치";
    prev = leafHash;
    if (proof.path.length > maxSteps) maxSteps = proof.path.length;
  }
  return confirmedText(body.audit.length, body.treeHead.treeSize, maxSteps);
}
function okText(text) {
  return typeof text === "string" && text.startsWith("감사 증명 확인됨");
}
async function keysChanged(body) {
  const presented = await materialize(presentedJwks(body));
  for (const key of presented) {
    const pinned = findKey(pinnedKeys, key.keyId);
    if (!pinned || pinned.x !== key.x) return true;
  }
  for (const entry of body.audit) if (!findKey(pinnedKeys, entry.keyId)) return true;
  return !findKey(pinnedKeys, body.treeHead.keyId);
}
async function checkGrowth(body) {
  const head = body.treeHead;
  if (head.origin !== lastTreeHead.origin || head.authorityId !== lastTreeHead.authorityId) return SUSPECT;
  if (head.treeSize < lastTreeHead.treeSize) return SUSPECT;
  if (head.treeSize === lastTreeHead.treeSize) return head.rootHash === lastTreeHead.rootHash ? "" : SUSPECT;
  try {
    const response = await call("/pilot/v1/audit/consistency?from=" + lastTreeHead.treeSize + "&to=" + head.treeSize, { headers: auth() });
    if (!response.ok) return SUSPECT;
    const proofBody = await response.json();
    const sth = proofBody.treeHead;
    if (!sth || !findKey(pinnedKeys, sth.keyId) || !(await verifySth(sth, pinnedKeys))) return SUSPECT;
    if (sth.treeSize !== head.treeSize || sth.rootHash !== head.rootHash || sth.origin !== head.origin || sth.authorityId !== head.authorityId) return SUSPECT;
    const consistent = await verifyConsistency(lastTreeHead.treeSize, head.treeSize, lastTreeHead.rootHash, head.rootHash, proofBody.proof || []);
    return consistent ? "" : SUSPECT;
  } catch {
    return SUSPECT;
  }
}
function agrees(body) {
  const ref = document.querySelector("#taskRef").value.trim();
  const origin = location.origin;
  if (body.taskRef !== ref || !body.treeHead || body.treeHead.origin !== origin) return false;
  if (!Array.isArray(body.audit) || body.audit.length === 0) return false;
  const signed = new Set();
  let revoked = false;
  for (const entry of body.audit) {
    const item = entry && entry.body;
    if (!item || item.origin !== origin || item.taskRef !== ref) return false;
    if (item.event === "task.revoked") revoked = true;
    if (item.event === "reservation.confirmed" && item.receiptId) signed.add(item.receiptId);
  }
  if ((body.status === "revoked") !== revoked) return false;
  const confirmed = (body.receipts || []).filter((item) => item && item.status === "confirmed");
  if (confirmed.length !== signed.size) return false;
  for (const item of confirmed) if (!signed.has(item.receiptId)) return false;
  return true;
}
async function verifyLookup(body) {
  if (!body || !body.treeHead || !Array.isArray(body.audit) || !Array.isArray(body.proofs)) return "감사 증명 불일치";
  if (!agrees(body)) return "감사 증명 불일치";
  if (!pinnedKeys) {
    const keys = await materialize(presentedJwks(body));
    if (keys.length === 0) return "감사 증명 불일치";
    const retired = mergedRetired(body);
    const text = await verifyBundle(body, keys, retired);
    if (!okText(text)) return text;
    keepRetired(retired);
    pinnedKeys = keys;
    lastTreeHead = body.treeHead;
    return text;
  }
  if (await keysChanged(body)) return SUSPECT;
  const growth = await checkGrowth(body);
  if (growth) return growth;
  const retired = mergedRetired(body);
  const text = await verifyBundle(body, pinnedKeys, retired);
  if (!okText(text)) return text;
  keepRetired(retired);
  // A lookup that finishes late must not move the pinned head back to a smaller tree.
  if (!lastTreeHead || body.treeHead.treeSize >= lastTreeHead.treeSize) lastTreeHead = body.treeHead;
  return text;
}
function paintReceipts(body) {
  const list = document.querySelector("#receipts");
  list.replaceChildren();
  const confirmed = (body.receipts || []).filter((item) => item.status === "confirmed");
  shownConfirmed = confirmed.length;
  for (const item of body.receipts || []) {
    const li = document.createElement("li");
    li.textContent = item.operationId + " " + (item.status === "confirmed" ? "예약 확정" : item.status === "aborted" ? "예약 중단" : "처리 중");
    list.appendChild(li);
  }
}
function call(url, init) {
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), 8000);
  return fetch(url, Object.assign({}, init, { signal: control.signal })).finally(() => clearTimeout(timer));
}
document.querySelector("#revoke").addEventListener("click", async () => {
  try {
    const response = await call(taskUrl() + "/revoke", { method: "POST", headers: auth(), body: "{}" });
    if (response.status === 204) showCommitted(true);
    else showUnknown();
  } catch {
    showUnknown();
  }
});
document.querySelector("#lookup").addEventListener("click", async () => {
  try {
    const response = await call(taskUrl(), { headers: auth() });
    if (!response.ok) { showUnknown(); return; }
    const body = await response.json();
    paintReceipts(body);
    showCommitted(body.status === "revoked");
    try { auditStatus.textContent = await verifyLookup(body); } catch { auditStatus.textContent = "감사 증명 불일치"; }
  } catch {
    showUnknown();
  }
});
`;
}

/** Owner page. The four outcomes stay visually separate. */
export function ownerPage(nonce?: string): string {
  const nonceAttr = nonce ? ` nonce="${nonce}"` : "";
  return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>시험 예약 철회</title>
  <style${nonceAttr}>
    body { margin: 0; font: 16px/1.5 sans-serif; background: #f4f1ea; color: #1c1915; }
    main { max-width: 40rem; margin: 0 auto; padding: 1.5rem; }
    h1 { font-size: 1.4rem; margin: 0 0 0.5rem; }
    .states { display: grid; gap: 0.5rem; margin: 1rem 0; }
    .state { padding: 0.7rem 0.8rem; background: #fff; border: 1px solid #d9d2c5; }
    .state strong { display: block; }
    .state.on { border-color: #1c1915; }
    label { display: block; margin: 0.6rem 0 0.2rem; }
    input { width: 100%; box-sizing: border-box; padding: 0.4rem; }
    button { margin: 0.8rem 0.4rem 0 0; padding: 0.45rem 0.7rem; }
    #live { min-height: 1.5rem; font-weight: 600; }
  </style>
</head>
<body>
<main>
  <h1>시험 예약 철회</h1>
  <p>이 화면은 한 사이트의 시험 예약만 다룹니다. 로컬에서 갱신을 멈춘 것과 서버에 철회가 기록된 것은 다릅니다.</p>
  <div class="states">
    <div class="state" id="state-stop"><strong>갱신 중지</strong>에이전트 프로그램이 다음 위임장 갱신을 로컬에서 멈춘 상태입니다. 이미 받은 위임장은 만료 전까지 쓰일 수 있습니다.</div>
    <div class="state" id="state-revoked"><strong>철회 확정</strong>서버에 철회 기록이 저장된 것이 이 화면에서 확인된 상태입니다. 응답을 받지 못하면 이 상태가 되지 않습니다.</div>
    <div class="state" id="state-confirmed"><strong>예약 확정</strong>철회보다 먼저 좌석 차감이 저장된 예약입니다. 철회가 확정되어도 이 예약은 취소된 것이 아닙니다.</div>
    <div class="state" id="state-unknown"><strong>결과 확인 필요</strong>응답이 없거나 시간 초과된 요청입니다. 완료로 표시하지 않습니다. 조회로 다시 확인합니다.</div>
  </div>
  <form id="owner">
    <label for="taskRef">업무 번호</label>
    <input id="taskRef" name="taskRef" autocomplete="off">
    <label for="session">시험 세션</label>
    <input id="session" name="session" autocomplete="off">
    <button type="button" id="revoke">철회 요청</button>
    <button type="button" id="lookup">결과 다시 조회</button>
  </form>
  <p id="live" role="status"></p>
  <p id="audit-status"></p>
  <ul id="receipts"></ul>
</main>
<script${nonceAttr}>${ownerScript()}</script>
</body>
</html>`;
}
