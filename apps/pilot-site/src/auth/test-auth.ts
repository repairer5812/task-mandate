import type { OnlineActor } from "@task-mandate/core";

function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(text);
  const copy = new ArrayBuffer(encoded.byteLength);
  const bytes = new Uint8Array(copy);
  bytes.set(encoded);
  return bytes;
}

function encode(bytes: Uint8Array<ArrayBuffer>): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decode(value: string): Uint8Array {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function mac(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", bytesOf(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return encode(new Uint8Array(await crypto.subtle.sign("HMAC", key, bytesOf(payload))));
}

/** Constant-time string equality. Length is folded into the difference so a short secret is not rejected early. */
export function sameSecret(left: string, right: string): boolean {
  const length = Math.max(left.length, right.length);
  let diff = left.length === right.length ? 0 : 1;
  for (let i = 0; i < length; i += 1) diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  return diff === 0;
}

function actor(value: unknown): OnlineActor | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.kind === "owner" && typeof record.iss === "string" && typeof record.sub === "string" && record.iss !== "" && record.sub !== "") {
    return { kind: "owner", iss: record.iss, sub: record.sub };
  }
  if (record.kind === "issuer" && typeof record.iss === "string" && typeof record.aud === "string" && record.iss !== "" && record.aud !== "") {
    return { kind: "issuer", iss: record.iss, aud: record.aud };
  }
  if (record.kind === "agent" && typeof record.keyId === "string" && record.keyId !== "") return { kind: "agent", keyId: record.keyId };
  return undefined;
}

/** Synthetic session for the isolated pilot. This is not an organizational IdP. */
export async function mintTestSession(secret: string, subject: OnlineActor): Promise<string> {
  const payload = encode(bytesOf(JSON.stringify(subject)));
  return `v1.${payload}.${await mac(secret, payload)}`;
}

export async function readTestSession(secret: string, header: string | undefined): Promise<OnlineActor | undefined> {
  if (!header) return undefined;
  const match = /^Bearer\s+v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(header.trim());
  if (!match) return undefined;
  const expected = await mac(secret, match[1]);
  if (!sameSecret(expected, match[2])) return undefined;
  try {
    return actor(JSON.parse(new TextDecoder().decode(decode(match[1]))));
  } catch {
    return undefined;
  }
}
