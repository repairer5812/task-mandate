import { verifyAuditConsistency, verifySignedTreeHead } from "/js/task-mandate.js";

function boot() {
  if (new URLSearchParams(window.location.search).get("mock") === "1") return;
  const bar = document.getElementById("audit-bar");
  if (!bar) return;
  let prevHead = null;
  let busy = false;

  // A hidden tab does not poll. It polls once when it is shown again.
  async function tick() {
    if (busy || document.hidden) return;
    busy = true;
    try {
      const res = await fetch("/civil/audit/head", { cache: "no-store", signal: AbortSignal.timeout(4000) });
      if (!res.ok) throw new Error("head");
      const data = await res.json();
      if (!data || !data.treeHead || !(await verifySignedTreeHead(data.treeHead, data.publicKey))) throw new Error("sth");
      const head = data.treeHead;
      let note = "";
      if (prevHead && prevHead.keyId === head.keyId && head.treeSize > prevHead.treeSize) {
        const consRes = await fetch("/civil/audit/consistency?from=" + String(prevHead.treeSize) + "&to=" + String(head.treeSize), { cache: "no-store", signal: AbortSignal.timeout(4000) });
        if (!consRes.ok) throw new Error("consistency");
        const cons = await consRes.json();
        const pass = await verifyAuditConsistency(prevHead, cons.treeHead, cons.proof, data.publicKey);
        if (!pass) throw new Error("consistency");
        note = ", 일관성 증명 통과";
      } else if (prevHead && (prevHead.keyId !== head.keyId || head.treeSize < prevHead.treeSize)) {
        prevHead = null;
      }
      prevHead = head;
      const root = typeof head.rootHash === "string" ? head.rootHash.slice(0, 12) : "";
      bar.hidden = false;
      bar.textContent = "감사 로그 " + String(head.treeSize) + "건, 루트 " + root + ", STH 서명 확인됨" + note;
    } catch {
      // Stay hidden until a signed head verifies. A later failure keeps the last good line.
    } finally {
      busy = false;
    }
  }

  tick();
  window.setInterval(tick, 2000);
  document.addEventListener("visibilitychange", tick);
}

boot();
