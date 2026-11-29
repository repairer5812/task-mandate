import { generateKeyPairSync, randomBytes } from "node:crypto";
import { ONLINE_CONSTRAINT, ONLINE_TASK, type OnlineBound } from "@task-mandate/core";
import { Pool } from "pg";
import { ensurePgSchema, type PgPoolLike } from "../src/index.js";

export const PG_URL = process.env.TEST_PG_URL;
export const ORIGIN = "https://pilot.example";
export const AUTHORITY = "auth-pilot";
export const T0 = 1_800_000_000;

export function ed25519(): JsonWebKey {
  return generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
}

export function owner(): { kind: "owner"; iss: string; sub: string } {
  return { kind: "owner", iss: "https://idp.example", sub: "owner-sub" };
}

export function bound(tid: string, tbeg: number, maxActions: number): OnlineBound {
  return {
    authorityId: AUTHORITY,
    aud: ORIGIN,
    iss: "urn:jwk-thumbprint:sha-256:principal-test",
    sub: "subject-1",
    tid,
    agentKeyId: "agent-key",
    principalThumb: "principal-test",
    taskType: ONLINE_TASK.reserve,
    resource: "room-3",
    params: { slot: "S1", seats: 1 },
    maxActions,
    tbeg,
    tend: T0 + 100_000,
    ownerIss: "https://idp.example",
    ownerSub: "owner-sub",
    constraints: [ONLINE_CONSTRAINT.state, ONLINE_CONSTRAINT.schema, ONLINE_CONSTRAINT.budget],
  };
}

export interface PgPair {
  schema: string;
  left: PgPoolLike;
  right: PgPoolLike;
  end: () => Promise<void>;
}

/** Two pools on a fresh schema. `end` drops the schema and closes both pools. */
export async function openPair(): Promise<PgPair> {
  if (!PG_URL) throw new Error("TEST_PG_URL is not set");
  const schema = `t${randomBytes(8).toString("hex")}`;
  const leftPool = new Pool({ connectionString: PG_URL, max: 8 });
  const rightPool = new Pool({ connectionString: PG_URL, max: 8 });
  const left: PgPoolLike = leftPool;
  const right: PgPoolLike = rightPool;
  const end = async () => {
    await rightPool.end();
    try {
      await leftPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await leftPool.end();
    }
  };
  try {
    await ensurePgSchema(left, { schema });
    await rightPool.query("SELECT 1");
  } catch (error) {
    await end();
    throw error;
  }
  return { schema, left, right, end };
}
