import { readChunksWithin } from "@task-mandate/core/internal";

export const DEMO_BODY_LIMIT = 1024;

export function declaredBodyLength(request: Request): number | undefined {
  const header = request.headers.get("content-length");
  if (header === null) return undefined;
  const text = header.trim();
  if (!/^\d+$/.test(text)) return Number.POSITIVE_INFINITY;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : Number.POSITIVE_INFINITY;
}

// If Content-Length is over the cap, do not read the body. If it is absent, read only up to the cap.
// Clone before reading so a later signature check can still see the original body.
export async function readBodyWithin(request: Request, limit = DEMO_BODY_LIMIT): Promise<Uint8Array | undefined> {
  const declared = declaredBodyLength(request);
  if (declared !== undefined && declared > limit) return undefined;
  const stream = request.clone().body;
  if (!stream) return new Uint8Array();
  return readChunksWithin(stream.getReader(), limit);
}
