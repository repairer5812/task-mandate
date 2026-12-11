import { ONLINE_CONSTRAINT, ONLINE_JWK, ONLINE_PATH, ONLINE_PROFILE, ONLINE_TASK } from "@task-mandate/core";

/** Discovery document. Clients still pin origin, authority, and keys out of band. */
export function discoveryDocument(origin: string, authorityId: string, auditPublicKeys: readonly JsonWebKey[], auditKeys: readonly { keyId: string; publicKey: JsonWebKey; status: "active" | "retired"; retiredAtTreeSize?: number }[]) {
  return {
    schema_version: ONLINE_PROFILE.schemaVersion,
    origin,
    profiles: [ONLINE_PROFILE.vct],
    authority_id: authorityId,
    paths: { tasks: ONLINE_PATH.tasks, chunks: `${ONLINE_PATH.tasks}/{taskRef}/${ONLINE_PATH.chunks}`, revoke: `${ONLINE_PATH.tasks}/{taskRef}/${ONLINE_PATH.revoke}`, task: `${ONLINE_PATH.tasks}/{taskRef}`, reservations: ONLINE_PATH.reservations },
    key_format: { kty: ONLINE_JWK.kty, crv: ONLINE_JWK.crv },
    task_schemas: [ONLINE_TASK.reserve],
    required_constraints: [ONLINE_CONSTRAINT.state, ONLINE_CONSTRAINT.schema, ONLINE_CONSTRAINT.budget],
    auditPublicKeys,
    auditKeys,
  };
}
