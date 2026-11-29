import type { IssueInput, SignedReceiptProof, SignedTreeHead } from "@task-mandate/core";

export function issueMandate(input: IssueInput): Promise<string>;
export function canonicalJson(value: unknown): string;
export function verifyReceiptProof(proof: SignedReceiptProof, publicKeyJwk: JsonWebKey): Promise<boolean>;
export function verifyAuditConsistency(oldHead: SignedTreeHead, newHead: SignedTreeHead, proof: readonly string[], publicKeyJwk: JsonWebKey): Promise<boolean>;
export function verifySignedTreeHead(head: SignedTreeHead, publicKeyJwk: JsonWebKey): Promise<boolean>;
export function signRequest(
  req: Request,
  opts: {
    mandate: string | (() => string | Promise<string>);
    agentKey: JsonWebKey;
    now?: Date;
  },
): Promise<Request>;
