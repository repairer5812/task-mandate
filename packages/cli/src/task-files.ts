import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { writeSecret } from "./cli-basic.js";
import { assertTaskId, isTaskId, parseTaskRecord, type TaskRecord, taskPhase } from "./task-record.js";

const TASK_FILE = "task.json";
const PRINCIPAL_FILE = "principal.jwk";
const AGENT_FILE = "agent.pub.jwk";
const STOPPED_FILE = "stopped";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export interface LoadedTask {
  record: TaskRecord;
  stopped: boolean;
  principalKey?: JsonWebKey;
  agentPublicKey: JsonWebKey;
}

export function taskHome(env: NodeJS.ProcessEnv = process.env): string {
  const given = env.TM_HOME;
  if (typeof given === "string" && given !== "") return path.resolve(given);
  return path.join(homedir(), ".task-mandate");
}

function taskDir(home: string, taskId: string): string {
  assertTaskId(taskId);
  return path.join(path.resolve(home), taskId);
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ENOENT";
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// chmod only a directory this process created. An existing TM_HOME, including one reached by a symlink, keeps its mode.
async function ensureDir(dir: string): Promise<void> {
  try {
    await mkdir(dir, { mode: DIR_MODE });
  } catch (error) {
    if (isErrno(error, "EEXIST")) return;
    if (!isErrno(error, "ENOENT")) throw error;
    await mkdir(path.dirname(dir), { recursive: true });
    try {
      await mkdir(dir, { mode: DIR_MODE });
    } catch (again) {
      if (isErrno(again, "EEXIST")) return;
      throw again;
    }
  }
  await chmod(dir, DIR_MODE);
}

export async function atomicWrite(file: string, data: string, mode: number = FILE_MODE): Promise<void> {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(tmp, data, { encoding: "utf8", mode });
    await chmod(tmp, mode);
    await rename(tmp, target);
    await chmod(target, mode);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

function parseJwk(text: string, label: string): JsonWebKey {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`could not read ${label}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`could not read ${label}`);
  return parsed as JsonWebKey;
}

export async function createTask(home: string, record: TaskRecord, keys: { principal: JsonWebKey; agent: JsonWebKey }, mandate: string): Promise<void> {
  const root = path.resolve(home);
  const dir = taskDir(home, record.taskId);
  await ensureDir(root);
  await ensureDir(dir);
  await writeSecret(path.join(dir, PRINCIPAL_FILE), json(keys.principal));
  try {
    await atomicWrite(path.join(dir, AGENT_FILE), json(keys.agent));
    await mkdir(path.dirname(path.resolve(record.outPath)), { recursive: true });
    await writeSecret(record.outPath, `${mandate.trim()}\n`);
    await atomicWrite(path.join(dir, TASK_FILE), json(record));
  } catch (error) {
    // The task was not created. Do not leave the principal key copy behind.
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function readRecord(home: string, taskId: string): Promise<TaskRecord> {
  try {
    const text = await readFile(path.join(taskDir(home, taskId), TASK_FILE), "utf8");
    const record = parseTaskRecord(JSON.parse(text) as unknown);
    if (record.taskId !== taskId) throw new Error("task id does not match");
    return record;
  } catch (error) {
    if (isEnoent(error)) throw new Error(`task not found: ${taskId}`);
    throw error;
  }
}

export async function loadTask(home: string, taskId: string): Promise<LoadedTask> {
  const record = await readRecord(home, taskId);
  const dir = taskDir(home, taskId);
  const stopped = await fileExists(path.join(dir, STOPPED_FILE));
  const agentPublicKey = parseJwk(await readFile(path.join(dir, AGENT_FILE), "utf8"), "agent key");
  let principalKey: JsonWebKey | undefined;
  try {
    principalKey = parseJwk(await readFile(path.join(dir, PRINCIPAL_FILE), "utf8"), "principal key");
  } catch (error) {
    // A stopped or finished task can be reported again after the key copy is gone.
    if (!isEnoent(error) || taskPhase(record, stopped, new Date()) === "running") throw error;
  }
  return { record, stopped, principalKey, agentPublicKey };
}

export async function readTasks(home: string): Promise<{ record: TaskRecord; stopped: boolean }[]> {
  let names: string[];
  try {
    names = await readdir(home);
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
  const found: { record: TaskRecord; stopped: boolean }[] = [];
  for (const name of names.sort()) {
    if (!isTaskId(name)) continue;
    const dir = path.join(path.resolve(home), name);
    try {
      if (!(await stat(dir)).isDirectory()) continue;
      const record = parseTaskRecord(JSON.parse(await readFile(path.join(dir, TASK_FILE), "utf8")) as unknown);
      if (record.taskId !== name) continue;
      found.push({ record, stopped: await fileExists(path.join(dir, STOPPED_FILE)) });
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
  }
  return found;
}

// The copy under the task folder is deleted on stop and on finish. The key file passed to tm stays where the operator put it.
export async function removePrincipalKey(home: string, taskId: string): Promise<void> {
  await rm(path.join(taskDir(home, taskId), PRINCIPAL_FILE), { force: true });
}

export async function markStopped(home: string, taskId: string): Promise<TaskRecord> {
  assertTaskId(taskId);
  // Remove the key copy first, so a damaged task record cannot keep it on disk.
  await removePrincipalKey(home, taskId);
  const record = await readRecord(home, taskId);
  await atomicWrite(path.join(taskDir(home, taskId), STOPPED_FILE), "");
  return record;
}

export async function isStopped(home: string, taskId: string): Promise<boolean> {
  assertTaskId(taskId);
  return fileExists(path.join(taskDir(home, taskId), STOPPED_FILE));
}

export async function saveCurrent(home: string, taskId: string, window: { nbf: Date; exp: Date }, subject?: string): Promise<void> {
  const record = await readRecord(home, taskId);
  const next: TaskRecord = { ...record, ...(record.subject === undefined && subject !== undefined ? { subject } : {}), current: { nbf: window.nbf.toISOString(), exp: window.exp.toISOString() } };
  await atomicWrite(path.join(taskDir(home, taskId), TASK_FILE), json(next));
}

// Replace the output file first, then the state file. A failed output write leaves state unchanged.
export async function saveIssued(home: string, taskId: string, window: { nbf: Date; exp: Date }, outPath: string, mandate: string, subject?: string): Promise<void> {
  await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
  await writeSecret(outPath, mandate);
  await saveCurrent(home, taskId, window, subject);
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === code;
}

export { withTaskLock } from "./task-lock.js";
