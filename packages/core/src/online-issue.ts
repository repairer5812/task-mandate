import { assertOrigin } from "./config.js";
import { TaskMandateError } from "./error.js";
import { signSdJwtVc } from "./issue.js";
import { importPrivateKey, normalizePublicJwk, randomId, thumbprint } from "./jwk.js";
import { readAttestationClaims } from "./person.js";
import { CLAIM, ISSUER_PREFIX, ONLINE_CLAIM, ONLINE_CONSTRAINT, ONLINE_PROFILE } from "./profile.js";
import { unixSeconds } from "./util.js";

/** Fields for a pilot mandate. Every listed field is signed. */
export interface OnlineIssueInput {
  principalKey: JsonWebKey;
  agentPublicKey: JsonWebKey;
  audience: string;
  authorityId: string;
  task: { type: string; resource: string; params: Record<string, unknown> };
  limits: { maxActions: number };
  taskId: string;
  taskBegin: Date;
  taskEnd: Date;
  personAttestation: string;
  notBefore?: Date;
  durationSec: number;
  now?: Date;
  /** Defaults to the three pilot constraints. Tests pass a smaller set. */
  requiredConstraints?: readonly string[];
  /** Fixed chunk id. Omitted values are random. */
  jti?: string;
  /** Copied into the token and ignored. The verifier must not fetch them. */
  statusUrl?: string;
  jwksUri?: string;
  schemaUrl?: string;
}

const MAX_ISSUE_SEC = 2_592_000;

function date(value: Date, label: string): number {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new TaskMandateError("INPUT_INVALID", `${label} must be a Date`);
  return unixSeconds(value);
}

function rejectPrivate(jwk: JsonWebKey): void {
  if (jwk.d !== undefined || jwk.k !== undefined) throw new TaskMandateError("INPUT_INVALID", "agent public key must not include a private field");
}

/** Issue a pilot online mandate. v0 `issueMandate` is unchanged. */
export async function issueOnlineMandate(input: OnlineIssueInput): Promise<string> {
  assertOrigin(input.audience, "INPUT_INVALID");
  if (typeof input.authorityId !== "string" || input.authorityId === "") throw new TaskMandateError("INPUT_INVALID", "authorityId is missing");
  if (typeof input.taskId !== "string" || input.taskId === "") throw new TaskMandateError("INPUT_INVALID", "taskId is missing");
  if (!Number.isInteger(input.durationSec) || input.durationSec < 1 || input.durationSec > MAX_ISSUE_SEC) {
    throw new TaskMandateError("INPUT_INVALID", "durationSec must be an integer from 1 to 2592000");
  }
  if (!Number.isInteger(input.limits.maxActions) || input.limits.maxActions < 1) {
    throw new TaskMandateError("INPUT_INVALID", "maxActions must be an integer greater than or equal to 1");
  }
  if (typeof input.task.type !== "string" || input.task.type === "" || typeof input.task.resource !== "string" || input.task.resource === "") {
    throw new TaskMandateError("INPUT_INVALID", "task type and resource are required");
  }
  rejectPrivate(input.agentPublicKey);
  const issuedAt = input.now ?? new Date();
  const starts = input.notBefore ?? issuedAt;
  if (input.notBefore !== undefined) date(input.notBefore, "notBefore");
  const exp = unixSeconds(starts) + input.durationSec;
  const tend = date(input.taskEnd, "taskEnd");
  const tbeg = date(input.taskBegin, "taskBegin");
  if (tend < exp) throw new TaskMandateError("INPUT_INVALID", "taskEnd is earlier than chunk expiry");
  if (tbeg > unixSeconds(starts)) throw new TaskMandateError("INPUT_INVALID", "taskBegin is later than the chunk start");
  const personAttestation = input.personAttestation.trim();
  const attestation = readAttestationClaims(personAttestation);
  if (attestation.exp < exp) throw new TaskMandateError("INPUT_INVALID", "person attestation expires before the chunk");
  const constraints = input.requiredConstraints ?? [ONLINE_CONSTRAINT.state, ONLINE_CONSTRAINT.schema, ONLINE_CONSTRAINT.budget];
  const principalKey = await importPrivateKey(input.principalKey);
  const principalPublic = normalizePublicJwk(input.principalKey);
  const agentPublic = normalizePublicJwk(input.agentPublicKey);
  const claims: Record<string, unknown> = {
    [CLAIM.vct]: ONLINE_PROFILE.vct,
    [ONLINE_CLAIM.authorityId]: input.authorityId,
    [ONLINE_CLAIM.requiredConstraints]: [...constraints],
    [CLAIM.iss]: `${ISSUER_PREFIX}${await thumbprint(principalPublic)}`,
    [CLAIM.sub]: attestation.sub,
    [CLAIM.aud]: input.audience,
    [CLAIM.cnf]: { [CLAIM.jwk]: agentPublic },
    [CLAIM.task]: { [CLAIM.type]: input.task.type, [CLAIM.resource]: input.task.resource, [CLAIM.params]: input.task.params },
    [CLAIM.limits]: { [CLAIM.maxActions]: input.limits.maxActions },
    [CLAIM.tid]: input.taskId,
    [CLAIM.tbeg]: tbeg,
    [CLAIM.tend]: tend,
    [CLAIM.iat]: unixSeconds(issuedAt),
    [CLAIM.nbf]: unixSeconds(starts),
    [CLAIM.exp]: exp,
    [CLAIM.jti]: input.jti ?? randomId(),
    [CLAIM.pa]: personAttestation,
  };
  if (input.statusUrl !== undefined) claims[ONLINE_CLAIM.statusUrl] = input.statusUrl;
  if (input.jwksUri !== undefined) claims[ONLINE_CLAIM.jwksUri] = input.jwksUri;
  if (input.schemaUrl !== undefined) claims[ONLINE_CLAIM.schemaUrl] = input.schemaUrl;
  return signSdJwtVc(principalKey, principalPublic, claims);
}
