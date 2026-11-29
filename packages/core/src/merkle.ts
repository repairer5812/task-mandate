import { base64UrlToUint8Array, uint8ArrayToBase64Url } from "@sd-jwt/core";
import { TaskMandateError } from "./error.js";

/** Unpadded base64url SHA-256 of empty bytes (RFC 9162 empty Merkle tree head). */
export const EMPTY_TREE_HASH = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU";

const DIGEST_BYTES = 32;
const DIGEST_RE = /^[A-Za-z0-9_-]{43}$/;

async function sha256Digest(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return uint8ArrayToBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", copy)));
}

function decodeDigest(digest: string): Uint8Array | undefined {
  if (!DIGEST_RE.test(digest)) return undefined;
  try {
    const raw = base64UrlToUint8Array(digest);
    return raw.byteLength === DIGEST_BYTES ? raw : undefined;
  } catch {
    return undefined;
  }
}

function assertRange(valid: boolean, message: string): void {
  if (!valid) throw new TaskMandateError("INPUT_INVALID", message);
}

/** Largest power of two strictly less than `size` (`size >= 2`). */
export function merkleSplitSize(size: number): number {
  assertRange(Number.isSafeInteger(size) && size >= 2, "tree size must be at least 2 to split");
  let split = 1;
  while (split * 2 < size) split *= 2;
  return split;
}

/** RFC 9162 leaf hash: SHA-256(0x00 || payloadBytes). */
export function merkleLeafHash(payloadBytes: Uint8Array): Promise<string> {
  const preimage = new Uint8Array(1 + payloadBytes.byteLength);
  preimage[0] = 0x00;
  preimage.set(payloadBytes, 1);
  return sha256Digest(preimage);
}

/** RFC 9162 interior node hash: SHA-256(0x01 || left || right). */
export function merkleNodeHash(left: string, right: string): Promise<string> {
  const leftBytes = decodeDigest(left);
  const rightBytes = decodeDigest(right);
  assertRange(leftBytes !== undefined && rightBytes !== undefined, "merkle node children must be 32-byte base64url digests");
  const preimage = new Uint8Array(1 + DIGEST_BYTES * 2);
  preimage[0] = 0x01;
  preimage.set(leftBytes!, 1);
  preimage.set(rightBytes!, 1 + DIGEST_BYTES);
  return sha256Digest(preimage);
}

/** Recursive RFC 9162 Merkle tree hash over encoded leaf hashes. */
export async function merkleRoot(leafHashes: readonly string[]): Promise<string> {
  if (leafHashes.length === 0) return EMPTY_TREE_HASH;
  if (leafHashes.length === 1) {
    assertRange(decodeDigest(leafHashes[0]) !== undefined, "merkle leaf hash must be a valid 32-byte base64url digest");
    return leafHashes[0];
  }
  const split = merkleSplitSize(leafHashes.length);
  const [left, right] = await Promise.all([merkleRoot(leafHashes.slice(0, split)), merkleRoot(leafHashes.slice(split))]);
  return merkleNodeHash(left, right);
}

function collectInclusionRanges(leafIndex: number, treeSize: number, offset: number): Array<[number, number]> {
  if (treeSize === 1) return [];
  const split = merkleSplitSize(treeSize);
  if (leafIndex < split) return [...collectInclusionRanges(leafIndex, split, offset), [offset + split, offset + treeSize]];
  return [...collectInclusionRanges(leafIndex - split, treeSize - split, offset + split), [offset, offset + split]];
}

/** Subtree `[start, end)` ranges required for an RFC 9162 inclusion proof. */
export function inclusionProofRanges(leafIndex: number, treeSize: number): Array<[number, number]> {
  assertRange(Number.isSafeInteger(treeSize) && treeSize >= 1, "treeSize must be a positive integer");
  assertRange(Number.isSafeInteger(leafIndex) && leafIndex >= 0 && leafIndex < treeSize, "leafIndex out of tree bounds");
  return collectInclusionRanges(leafIndex, treeSize, 0);
}

/** Build an O(log N) RFC 9162 inclusion proof for `leafIndex`. */
export function buildInclusionProof(leafHashes: readonly string[], leafIndex: number, treeSize = leafHashes.length): Promise<string[]> {
  assertRange(Number.isSafeInteger(treeSize) && treeSize <= leafHashes.length, "treeSize exceeds leafHashes length");
  const ranges = inclusionProofRanges(leafIndex, treeSize);
  return Promise.all(ranges.map(([start, end]) => merkleRoot(leafHashes.slice(start, end))));
}

function collectConsistencyRanges(firstSize: number, secondSize: number, known: boolean, offset: number): Array<[number, number]> {
  if (firstSize === secondSize) return known ? [] : [[offset, offset + secondSize]];
  const split = merkleSplitSize(secondSize);
  if (firstSize <= split) return [...collectConsistencyRanges(firstSize, split, known, offset), [offset + split, offset + secondSize]];
  return [...collectConsistencyRanges(firstSize - split, secondSize - split, false, offset + split), [offset, offset + split]];
}

/** Subtree `[start, end)` ranges required for an RFC 9162 consistency proof. */
export function consistencyProofRanges(firstSize: number, secondSize: number): Array<[number, number]> {
  assertRange(Number.isSafeInteger(firstSize) && firstSize >= 0, "firstSize must be a non-negative integer");
  assertRange(Number.isSafeInteger(secondSize) && secondSize >= firstSize, "secondSize must be >= firstSize");
  if (firstSize === 0 || firstSize === secondSize) return [];
  return collectConsistencyRanges(firstSize, secondSize, true, 0);
}

/** Build an O(log N) RFC 9162 consistency proof between `firstSize` and `secondSize`. */
export function buildConsistencyProof(leafHashes: readonly string[], firstSize: number, secondSize = leafHashes.length): Promise<string[]> {
  assertRange(Number.isSafeInteger(secondSize) && secondSize <= leafHashes.length, "secondSize exceeds leafHashes length");
  const ranges = consistencyProofRanges(firstSize, secondSize);
  return Promise.all(ranges.map(([start, end]) => merkleRoot(leafHashes.slice(start, end))));
}

/** Verify an RFC 9162 inclusion proof against `rootHash`. */
export async function verifyInclusionProof(input: { leafHash: string; leafIndex: number; treeSize: number; path: readonly string[]; rootHash: string }): Promise<boolean> {
  const { leafHash, leafIndex, treeSize, path, rootHash } = input;
  if (!Number.isSafeInteger(treeSize) || treeSize < 1 || !Number.isSafeInteger(leafIndex) || leafIndex < 0 || leafIndex >= treeSize) return false;
  if (!decodeDigest(leafHash) || !decodeDigest(rootHash)) return false;
  if (treeSize === 1) return path.length === 0 && leafHash === rootHash;
  if (path.length === 0) return false;
  let fn = leafIndex;
  let sn = treeSize - 1;
  let hash = leafHash;
  for (const sibling of path) {
    if (sn === 0 || !decodeDigest(sibling)) return false;
    if (fn % 2 === 1 || fn === sn) {
      hash = await merkleNodeHash(sibling, hash);
      while (fn !== 0 && fn % 2 === 0) {
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
      }
    } else {
      hash = await merkleNodeHash(hash, sibling);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && hash === rootHash;
}

/** Verify an RFC 9162 append-only consistency proof between two tree heads. */
export async function verifyConsistencyProof(input: { firstSize: number; secondSize: number; firstRoot: string; secondRoot: string; proof: readonly string[] }): Promise<boolean> {
  const { firstSize, secondSize, firstRoot, secondRoot, proof } = input;
  if (!Number.isSafeInteger(firstSize) || firstSize < 0 || !Number.isSafeInteger(secondSize) || secondSize < firstSize) return false;
  if (!decodeDigest(firstRoot) || !decodeDigest(secondRoot)) return false;
  if (firstSize === 0) return proof.length === 0 && firstRoot === EMPTY_TREE_HASH && (secondSize > 0 || secondRoot === EMPTY_TREE_HASH);
  if (firstSize === secondSize) return proof.length === 0 && firstRoot === secondRoot;
  if (proof.length === 0) return false;
  let fn = firstSize - 1;
  let sn = secondSize - 1;
  while (fn % 2 === 1) {
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  let fr = fn === 0 ? firstRoot : proof[0];
  let sr = fr;
  if (!decodeDigest(fr)) return false;
  for (let i = fn === 0 ? 0 : 1; i < proof.length; i += 1) {
    const node = proof[i];
    if (sn === 0 || !decodeDigest(node)) return false;
    if (fn % 2 === 1 || fn === sn) {
      [fr, sr] = await Promise.all([merkleNodeHash(node, fr), merkleNodeHash(node, sr)]);
      while (fn !== 0 && fn % 2 === 0) {
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
      }
    } else {
      sr = await merkleNodeHash(sr, node);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && fr === firstRoot && sr === secondRoot;
}
