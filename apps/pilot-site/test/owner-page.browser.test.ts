import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { bindOwner, issueOnlineMandate, issuePersonAttestation, ONLINE_TASK, openOnlineMandate, pairwiseId } from "@task-mandate/core";
import { describe, expect, it } from "vitest";
import { createPilotApp } from "../src/app.js";
import { mintTestSession } from "../src/auth/test-auth.js";
import { openPilotStore, type PilotStore } from "../src/store/online-store.js";
import { AUTHORITY, CONSTRAINTS, ed25519, HANDLER_SECRET, IDP, NOW, PERSON_SECRET, pub, SESSION_SECRET } from "./fixture.js";

function findPlaywrightPackage(): string | undefined {
  const fromEnv = process.env.PILOT_PLAYWRIGHT_PACKAGE;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const local = join(homedir(), ".local", "share", "mobile-control", "node_modules", "playwright", "package.json");
  return existsSync(local) ? local : undefined;
}

function findChromeBinary(): string | undefined {
  const fromEnv = process.env.PILOT_CHROME;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const cacheRoot = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cacheRoot)) return undefined;
  for (const dir of readdirSync(cacheRoot)
    .filter((name) => name.startsWith("chromium-"))
    .sort()
    .reverse()) {
    for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
      const candidate = join(cacheRoot, dir, sub);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

const PLAYWRIGHT_PACKAGE = findPlaywrightPackage();
const CHROME = findChromeBinary();
const hasBrowser = Boolean(PLAYWRIGHT_PACKAGE && CHROME);
const EVIDENCE = fileUrlRoot("../../../lab/results/m1-e2e");
const TASK_END = new Date(NOW.getTime() + 86_400_000);
const HOP = new Set(["connection", "content-length", "expect", "keep-alive", "transfer-encoding"]);

interface Screen {
  stop: boolean;
  revoked: boolean;
  confirmed: boolean;
  unknown: boolean;
  live: string;
  receipts: string;
}

interface PwResponse {
  status(): number;
  url(): string;
  request(): { method(): string };
}

interface PwRoute {
  fetch(): Promise<PwResponse>;
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
  request(): { method(): string };
}

interface PwPage {
  goto(url: string): Promise<unknown>;
  fill(selector: string, value: string): Promise<void>;
  click(selector: string): Promise<void>;
  route(pattern: string | ((url: URL) => boolean), handler: (route: PwRoute) => Promise<void>): Promise<void>;
  unroute(pattern: string | ((url: URL) => boolean)): Promise<void>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
  on(event: "request", handler: (request: { url(): string }) => void): void;
  evaluate<T>(fn: () => T): Promise<T>;
  waitForFunction(fn: () => boolean, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  waitForResponse(predicate: (response: PwResponse) => boolean): Promise<PwResponse>;
}

interface PwBrowser {
  newContext(options: { viewport: { width: number; height: number } }): Promise<{ newPage(): Promise<PwPage> }>;
  close(): Promise<void>;
}

function fileUrlRoot(relative: string): string {
  return new URL(relative, import.meta.url).pathname;
}

function launchBrowser(): Promise<PwBrowser> {
  if (!PLAYWRIGHT_PACKAGE || !existsSync(PLAYWRIGHT_PACKAGE)) throw new Error("playwright package is missing");
  if (!CHROME || !existsSync(CHROME)) throw new Error("chromium binary is missing");
  const loaded = createRequire(PLAYWRIGHT_PACKAGE)("playwright") as { chromium: { launch(options: { executablePath: string; headless: boolean; args: string[] }): Promise<PwBrowser> } };
  return loaded.chromium.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-sync", "--no-first-run"] });
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function serve(app: () => ReturnType<typeof createPilotApp> | undefined): Server {
  return createServer(async (req, res) => {
    try {
      await forward(app(), req, res);
    } catch (error) {
      res.statusCode = 500;
      res.end(error instanceof Error ? error.message : "server error");
    }
  });
}

async function forward(app: ReturnType<typeof createPilotApp> | undefined, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!app) {
    res.statusCode = 503;
    res.end("app is not ready");
    return;
  }
  const body = await readBody(req);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP.has(key)) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else headers.set(key, value);
  }
  const method = req.method ?? "GET";
  const url = `http://${headers.get("host") ?? "127.0.0.1"}${req.url ?? "/"}`;
  const copy = new ArrayBuffer(body.byteLength);
  new Uint8Array(copy).set(body);
  const payload = method === "GET" || method === "HEAD" || copy.byteLength === 0 ? undefined : copy;
  const response = await app.fetch(new Request(url, { method, headers, body: payload }));
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  res.end(Buffer.from(await response.arrayBuffer()));
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("pilot server has no port");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function observe(store: PilotStore, taskRef: string) {
  const seen = store.inspect(taskRef);
  return {
    status: seen?.status ?? null,
    generation: seen?.generation ?? null,
    pending: seen?.pending ?? null,
    confirmed: seen?.confirmed ?? null,
    revokedAt: seen?.revokedAt ?? null,
    seats: store.seatRemaining("room-3", "S1") ?? null,
    receipts: (seen?.receipts ?? []).map((item) => ({ operationId: item.operationId, status: item.status, seats: item.seats })),
  };
}

async function screenOf(page: PwPage): Promise<Screen> {
  return page.evaluate(() => ({
    stop: document.querySelector("#state-stop")?.classList.contains("on") ?? false,
    revoked: document.querySelector("#state-revoked")?.classList.contains("on") ?? false,
    confirmed: document.querySelector("#state-confirmed")?.classList.contains("on") ?? false,
    unknown: document.querySelector("#state-unknown")?.classList.contains("on") ?? false,
    live: document.querySelector("#live")?.textContent ?? "",
    receipts: document.querySelector("#receipts")?.textContent ?? "",
  }));
}

async function clearLive(page: PwPage): Promise<void> {
  await page.evaluate(() => {
    const live = document.querySelector("#live");
    if (live) live.textContent = "";
    document.querySelector("#state-unknown")?.classList.remove("on");
  });
}

describe.skipIf(!hasBrowser)("owner page in a local browser", () => {
  it("keeps revoke and a confirmed reservation understandable after lost and timed-out responses", async () => {
    const filename = join(mkdtempSync(join(tmpdir(), "pilot-browser-")), "state.sqlite");
    const now = () => NOW;
    const store = openPilotStore(filename, { now, clockSkewSec: 30, allowEphemeralAuditKey: true });
    let app: ReturnType<typeof createPilotApp> | undefined;
    const server = serve(() => app);
    let browser: PwBrowser | undefined;
    const hosts = new Set<string>();
    const shots: string[] = [];
    const steps: Record<string, unknown> = {};
    let passed = false;
    try {
      const origin = await listen(server);
      const idp = await ed25519();
      const principal = await ed25519();
      const agent = await ed25519();
      const ownerSub = await pairwiseId(PERSON_SECRET, "person-1", origin);
      const session = await mintTestSession(SESSION_SECRET, { kind: "owner", iss: IDP, sub: ownerSub });
      const pa = await issuePersonAttestation({ idpKey: idp.priv, idpIssuer: IDP, secret: PERSON_SECRET, personId: "person-1", audience: origin, principalPublicKey: principal.pub, durationSec: 86_400, now: NOW });
      store.seedSeats("room-3", "S1", 4);
      app = createPilotApp({ origin, authorityId: AUTHORITY, store, handlerSecret: HANDLER_SECRET, sessionSecret: SESSION_SECRET, allowTestAuth: true, allowEphemeralAuditKey: true, personIssuers: [{ iss: IDP, jwks: [pub(idp)] }], now, clockSkewSec: 30 });
      const token = await issueOnlineMandate({
        principalKey: principal.priv,
        agentPublicKey: agent.pub,
        audience: origin,
        authorityId: AUTHORITY,
        task: { type: ONLINE_TASK.reserve, resource: "room-3", params: { slot: "S1", seats: 1 } },
        limits: { maxActions: 3 },
        taskId: "browser-task",
        taskBegin: NOW,
        taskEnd: TASK_END,
        personAttestation: pa,
        durationSec: 3600,
        now: NOW,
      });
      const created = await fetch(`${origin}/pilot/v1/tasks`, { method: "POST", headers: { authorization: `Bearer ${session}`, "content-type": "application/json", origin }, body: JSON.stringify({ consent: true, mandate: token }) });
      if (created.status !== 201) throw new Error(`register failed: ${created.status} ${await created.text()}`);
      const taskRef = ((await created.json()) as { taskRef: string }).taskRef;
      const opened = await openOnlineMandate(token, [...CONSTRAINTS]);
      if (!opened.ok) throw new Error(opened.code);
      const bound = bindOwner(opened.mandate, IDP, ownerSub);
      const actor = { kind: "owner" as const, iss: IDP, sub: ownerSub };
      const chunk = await store.registerChunk({ actor, taskRef, jti: opened.mandate.jti, tokenHash: opened.mandate.tokenHash, nbf: opened.mandate.nbf, exp: opened.mandate.exp, bound });
      if (!chunk.ok) throw new Error(chunk.code);
      const admitted = await store.admit({
        bound,
        jti: opened.mandate.jti,
        tokenHash: opened.mandate.tokenHash,
        nonce: `browser-${crypto.randomUUID()}`,
        nonceTtlSec: 600,
        clockSkewSec: 30,
        facility: "room-3",
        slot: "S1",
        seats: 1,
        operationId: "kept-seat",
        contentHash: "kept-seat",
        onePerPerson: false,
        taskSlotKey: opened.mandate.tid,
        minSwitchSec: 600,
      });
      if (!admitted.ok) throw new Error(admitted.code);
      const committed = await store.commitReservation({ receiptId: admitted.value.receiptId });
      if (!committed.ok || committed.value.status !== "confirmed") throw new Error(committed.ok ? committed.value.status : committed.code);
      steps.seeded = observe(store, taskRef);
      expect(steps.seeded).toMatchObject({ status: "active", generation: 1, pending: 0, confirmed: 1, seats: 3, receipts: [{ operationId: "kept-seat", status: "confirmed", seats: 1 }] });

      browser = await launchBrowser();
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.protocol === "http:" || url.protocol === "https:") hosts.add(url.host);
      });
      await page.goto(`${origin}/pilot`);
      await page.fill("#taskRef", taskRef);
      await page.fill("#session", "not-a-session");
      const denied = page.waitForResponse((response) => response.url().endsWith("/revoke") && response.request().method() === "POST");
      await page.click("#revoke");
      expect((await denied).status()).toBe(401);
      await page.waitForFunction(() => document.querySelector("#live")?.textContent === "결과 확인 필요");
      const invalid = await screenOf(page);
      expect(invalid).toMatchObject({ stop: false, revoked: false, confirmed: false, unknown: true, live: "결과 확인 필요", receipts: "" });
      steps.invalidAuth = { http: 401, screen: invalid, db: observe(store, taskRef) };
      expect(steps.invalidAuth).toMatchObject({ db: { status: "active", generation: 1, confirmed: 1, seats: 3 } });
      shots.push(await shot(page, "01-invalid-auth.png"));

      let lostStatus = 0;
      await page.route("**/revoke", async (route) => {
        const response = await route.fetch();
        lostStatus = response.status();
        await route.abort("failed");
      });
      await clearLive(page);
      await page.fill("#session", session);
      await page.click("#revoke");
      await page.waitForFunction(() => document.querySelector("#live")?.textContent === "결과 확인 필요");
      expect(lostStatus).toBe(204);
      const lost = await screenOf(page);
      expect(lost).toMatchObject({ stop: false, revoked: false, confirmed: false, unknown: true, live: "결과 확인 필요" });
      steps.lostRevoke = { serverStatus: lostStatus, screen: lost, db: observe(store, taskRef) };
      expect(steps.lostRevoke).toMatchObject({ db: { status: "revoked", generation: 2, pending: 0, confirmed: 1, seats: 3, receipts: [{ status: "confirmed" }] } });
      shots.push(await shot(page, "02-lost-revoke.png"));

      await page.unroute("**/revoke");
      await page.click("#lookup");
      await page.waitForFunction(() => {
        const text = document.querySelector("#live")?.textContent ?? "";
        return text.includes("철회 확정") && text.includes("예약 확정");
      });
      const looked = await screenOf(page);
      expect(looked.stop).toBe(false);
      expect(looked.revoked).toBe(true);
      expect(looked.confirmed).toBe(true);
      expect(looked.unknown).toBe(false);
      expect(looked.live).toBe("철회 확정. 예약 확정 1건");
      expect(looked.receipts).toContain("kept-seat");
      expect(looked.receipts).toContain("예약 확정");
      steps.lookup = { screen: looked, db: observe(store, taskRef) };
      shots.push(await shot(page, "03-lookup-both.png"));

      await clearLive(page);
      const again = page.waitForResponse((response) => response.url().endsWith("/revoke") && response.request().method() === "POST");
      await page.click("#revoke");
      expect((await again).status()).toBe(204);
      await page.waitForFunction(() => (document.querySelector("#live")?.textContent ?? "").includes("예약 확정"));
      const repeated = await screenOf(page);
      expect(repeated).toMatchObject({ stop: false, revoked: true, confirmed: true, unknown: false, live: "철회 확정. 예약 확정 1건" });
      steps.secondRevoke = { http: 204, screen: repeated, db: observe(store, taskRef) };
      expect(steps.secondRevoke).toMatchObject({ db: { status: "revoked", generation: 2, confirmed: 1, seats: 3 } });
      shots.push(await shot(page, "04-revoke-204.png"));

      const slow = new AbortController();
      await page.route(
        (url) => url.pathname.startsWith("/pilot/v1/tasks/") && !url.pathname.endsWith("/revoke"),
        async (route) => {
          if (route.request().method() !== "GET") {
            await route.continue();
            return;
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 12_000);
            slow.signal.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve();
            });
          });
          try {
            await route.abort("timedout");
          } catch {
            // The page already aborted this read.
          }
        },
      );
      const started = Date.now();
      await page.click("#lookup");
      await page.waitForFunction(() => document.querySelector("#live")?.textContent === "결과 확인 필요", undefined, { timeout: 12_000 });
      const elapsedMs = Date.now() - started;
      expect(elapsedMs).toBeGreaterThanOrEqual(7_000);
      expect(elapsedMs).toBeLessThan(11_000);
      const timedOut = await screenOf(page);
      expect(timedOut).toMatchObject({ stop: false, revoked: false, confirmed: false, unknown: true, live: "결과 확인 필요", receipts: "" });
      steps.lookupTimeout = { elapsedMs, screen: timedOut, db: observe(store, taskRef) };
      expect(steps.lookupTimeout).toMatchObject({ db: { status: "revoked", generation: 2, pending: 0, confirmed: 1, seats: 3, receipts: [{ status: "confirmed" }] } });
      shots.push(await shot(page, "05-lookup-timeout.png"));
      slow.abort();

      const external = [...hosts].filter((host) => !host.startsWith("127.0.0.1:"));
      if (external.length > 0) throw new Error(`external hosts: ${external.join(",")}`);
      steps.hosts = [...hosts];
      passed = true;
      mkdirSync(EVIDENCE, { recursive: true });
      writeFileSync(join(EVIDENCE, "results.json"), `${JSON.stringify({ passed, origin, command: "pnpm exec vitest run apps/pilot-site/test/owner-page.browser.test.ts", chrome: CHROME ? basename(CHROME) : "missing", screenshots: shots, steps }, null, 2)}\n`);
    } finally {
      await browser?.close();
      if (server.listening) await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      store.close();
    }
    expect(passed).toBe(true);
  }, 45_000);
});

async function shot(page: PwPage, name: string): Promise<string> {
  mkdirSync(EVIDENCE, { recursive: true });
  const path = join(EVIDENCE, name);
  await page.screenshot({ path, fullPage: true });
  return name;
}
