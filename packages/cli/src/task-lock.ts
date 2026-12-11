import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const LOCK_DIR = "lock";
const LOCK_PID = "pid";
const CLEAN_DIR = "lock-clean";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const DEFAULT_STALE_MS = 30_000;
const PID_GRACE_MS = 1_000;
const WAIT_NOTICE_MS = 5_000;
const CLEAN_STALE_MS = 10_000;

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === code;
}

function isEnoent(error: unknown): boolean {
  return isErrno(error, "ENOENT");
}

// The lock path is one path segment. Callers use short ids as well as UUIDs.
function lockHome(home: string, taskId: string): string {
  if (taskId === "" || taskId === "." || taskId === ".." || taskId.includes("/") || taskId.includes("\\")) {
    throw new Error("task id format is invalid");
  }
  return path.join(path.resolve(home), taskId);
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrno(error, "EPERM");
  }
}

async function readLockPid(lockDir: string): Promise<number | undefined> {
  try {
    const text = (await readFile(path.join(lockDir, LOCK_PID), "utf8")).trim();
    if (!/^\d+$/.test(text)) return undefined;
    const pid = Number(text);
    return Number.isSafeInteger(pid) ? pid : undefined;
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

// A missing pid is stale only after the grace period, so a lock still being published is left alone.
async function lockIsStale(lockDir: string, staleMs: number): Promise<boolean> {
  let age: number;
  try {
    const info = await stat(lockDir);
    if (!info.isDirectory()) return true;
    age = Date.now() - info.mtimeMs;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
  const pid = await readLockPid(lockDir);
  if (pid !== undefined) return !pidAlive(pid);
  return age >= Math.max(staleMs, PID_GRACE_MS);
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Publish pid and directory together. Other waiters never see a lock directory with no pid file.
async function stageLock(dir: string): Promise<string> {
  const staging = path.join(dir, `.hold.${process.pid}.${crypto.randomUUID()}`);
  await mkdir(staging, { mode: DIR_MODE });
  try {
    await chmod(staging, DIR_MODE);
    const pidPath = path.join(staging, LOCK_PID);
    await writeFile(pidPath, `${process.pid}\n`, { encoding: "utf8", mode: FILE_MODE });
    await chmod(pidPath, FILE_MODE);
    return staging;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

// Move the lock aside in one rename, then delete it. Deleting in place would empty the directory first,
// and rename(2) may replace an empty directory, so a new holder's lock could be lost or the rmdir could fail.
async function discardLock(dir: string, lockDir: string): Promise<void> {
  const gone = path.join(dir, `.gone.${process.pid}.${crypto.randomUUID()}`);
  try {
    await rename(lockDir, gone);
  } catch (error) {
    if (isEnoent(error)) return;
    throw error;
  }
  await rm(gone, { recursive: true, force: true });
}

// Only one waiter removes a stale lock. The cleanup directory is removed before this returns.
// A cleanup directory left by a crashed waiter is cleared after CLEAN_STALE_MS.
async function reclaimStale(dir: string, lockDir: string, staleMs: number): Promise<boolean> {
  const clean = path.join(dir, CLEAN_DIR);
  try {
    await mkdir(clean, { mode: DIR_MODE });
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
    try {
      if (Date.now() - (await stat(clean)).mtimeMs >= CLEAN_STALE_MS) await rm(clean, { recursive: true, force: true });
    } catch (statError) {
      if (!isEnoent(statError)) throw statError;
    }
    return false;
  }
  try {
    if (!(await lockIsStale(lockDir, staleMs))) return false;
    await discardLock(dir, lockDir);
    return true;
  } finally {
    await rm(clean, { recursive: true, force: true });
  }
}

// Lock with an atomic directory rename. A dead holder's lock is removed by one waiter.
export async function withTaskLock<T>(home: string, taskId: string, body: () => Promise<T>, opts?: { staleMs?: number; sleep?: (ms: number) => Promise<void> }): Promise<T> {
  const dir = lockHome(home, taskId);
  const lockDir = path.join(dir, LOCK_DIR);
  const wait = opts?.sleep ?? sleep;
  const staleMs = opts?.staleMs ?? DEFAULT_STALE_MS;
  const started = Date.now();
  let noticed = false;
  for (;;) {
    const staging = await stageLock(dir);
    try {
      await rename(staging, lockDir);
      break;
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      if (!isErrno(error, "EEXIST") && !isErrno(error, "ENOTEMPTY")) throw error;
    }
    if (await reclaimStale(dir, lockDir, staleMs)) continue;
    if (!noticed && Date.now() - started > WAIT_NOTICE_MS) {
      noticed = true;
      const holder = await readLockPid(lockDir);
      process.stderr.write(`waiting for lock held by pid ${holder ?? "unknown"}\n`);
    }
    await wait(50);
  }
  try {
    return await body();
  } finally {
    await discardLock(dir, lockDir);
  }
}
