import { readFile } from "node:fs/promises";
import { ISSUER_PREFIX, normalizePublicJwk, thumbprint } from "@task-mandate/core";
import { CLAIM, isRecord, openMandate } from "@task-mandate/core/internal";

const MISMATCH = "person attestation does not match this task";

function payload(token: string): Record<string, unknown> | undefined {
  const body = token.split(".")[1];
  if (!body) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Subject of a task record written by 0.3.0, which did not store it. It is taken from the last issued chunk,
 * after checking that this principal key signed it for this task. Without such a chunk the task must be recreated.
 */
export async function recoverSubject(outPath: string, principalKey: JsonWebKey, taskId: string): Promise<string> {
  const fail = new Error("task record has no subject and the last chunk cannot confirm it; create the task again with tm delegate");
  let token: string;
  try {
    token = await readFile(outPath, "utf8");
  } catch {
    throw fail;
  }
  const opened = await openMandate(token);
  if (!opened.ok) throw fail;
  const issuer = `${ISSUER_PREFIX}${await thumbprint(normalizePublicJwk(principalKey))}`;
  if (opened.mandate.iss !== issuer || (opened.mandate.tid ?? opened.mandate.jti) !== taskId) throw fail;
  return opened.mandate.sub;
}

// The reread file must name this task's site, first subject, and principal key. Signature checks stay in core.
export function assertAttestationFits(token: string, site: string, principalKey: JsonWebKey, subject: string): void {
  const claims = payload(token);
  const cnf = claims ? claims[CLAIM.cnf] : undefined;
  const jwk = isRecord(cnf) ? cnf[CLAIM.jwk] : undefined;
  if (!claims || claims[CLAIM.aud] !== site || claims[CLAIM.sub] !== subject || !isRecord(jwk)) throw new Error(MISMATCH);
  let presented: string | undefined;
  try {
    presented = normalizePublicJwk(jwk).x;
  } catch {
    throw new Error(MISMATCH);
  }
  if (presented !== normalizePublicJwk(principalKey).x) throw new Error(MISMATCH);
}
