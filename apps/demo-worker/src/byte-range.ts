export type ByteRangeResult = { kind: "absent" } | { kind: "ignore" } | { kind: "partial"; start: number; end: number } | { kind: "unsatisfiable" };

const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/i;
const SUFFIX_RANGE = /^bytes=-(\d+)$/i;

function wholeNumber(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

// One range, the forms Safari sends for video: "0-1", "100-", "-500".
// A multi-range header is left to the full-file response.
export function resolveByteRange(header: string | null, size: number): ByteRangeResult {
  if (header === null) return { kind: "absent" };
  const value = header.trim();
  if (value === "") return { kind: "absent" };
  if (value.includes(",")) return { kind: "ignore" };

  const suffix = SUFFIX_RANGE.exec(value);
  if (suffix) {
    const length = wholeNumber(suffix[1] ?? "");
    if (length === null || length <= 0) return { kind: "ignore" };
    if (size <= 0) return { kind: "unsatisfiable" };
    const take = Math.min(length, size);
    return { kind: "partial", start: size - take, end: size - 1 };
  }

  const match = SINGLE_RANGE.exec(value);
  if (!match) return { kind: "ignore" };
  const startText = match[1] ?? "";
  const endText = match[2] ?? "";
  if (startText === "") return { kind: "ignore" };
  const start = wholeNumber(startText);
  if (start === null) return { kind: "ignore" };
  if (size <= 0 || start >= size) return { kind: "unsatisfiable" };
  if (endText === "") return { kind: "partial", start, end: size - 1 };
  const end = wholeNumber(endText);
  if (end === null || end < start) return { kind: "ignore" };
  return { kind: "partial", start, end: Math.min(end, size - 1) };
}
