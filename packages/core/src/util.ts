import { base64UrlToUint8Array } from "@sd-jwt/core";

/** WebCrypto algorithm name for Ed25519. */
export const ED25519: Algorithm = { name: "Ed25519" };

/** Plain object, not an array or null. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Unix time in whole seconds. */
export function unixSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

/** Verifier callback for the SD-JWT library. Ed25519 checks go through this function only. */
export function verifyEd25519(key: CryptoKey): (data: string, signature: string) => Promise<boolean> {
  return (data, signature) => crypto.subtle.verify(ED25519, key, Uint8Array.from(base64UrlToUint8Array(signature)), new TextEncoder().encode(data));
}

/**
 * True when a payload carries SD-JWT selective disclosure markers anywhere: an `_sd` or `_sd_alg` member,
 * or an array element of the form `{ "...": digest }`. This profile reads claims from the issuer JWT only.
 * Iterative, so deep nesting is scanned in full. The header size limit bounds the work.
 */
export function hasDisclosureMarkers(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const item = stack.pop();
    if (Array.isArray(item)) {
      for (const element of item) {
        if (isRecord(element) && Object.keys(element).length === 1 && "..." in element) return true;
        stack.push(element);
      }
    } else if (isRecord(item)) {
      if ("_sd" in item || "_sd_alg" in item) return true;
      for (const member of Object.values(item)) stack.push(member);
    }
  }
  return false;
}
