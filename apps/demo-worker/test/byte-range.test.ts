import { describe, expect, it } from "vitest";
import { resolveByteRange } from "../src/byte-range";

describe("video byte range", () => {
  it("parses the single ranges a video player sends", () => {
    expect(resolveByteRange(null, 1000)).toEqual({ kind: "absent" });
    expect(resolveByteRange("bytes=0-1", 1000)).toEqual({ kind: "partial", start: 0, end: 1 });
    expect(resolveByteRange("bytes=100-", 1000)).toEqual({ kind: "partial", start: 100, end: 999 });
    expect(resolveByteRange("bytes=-4", 1000)).toEqual({ kind: "partial", start: 996, end: 999 });
    expect(resolveByteRange("bytes=40-10", 1000)).toEqual({ kind: "ignore" });
    expect(resolveByteRange("bytes=0-1,2-3", 1000)).toEqual({ kind: "ignore" });
    expect(resolveByteRange("bytes=1000-1001", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(resolveByteRange("bytes=20-5000", 100)).toEqual({ kind: "partial", start: 20, end: 99 });
  });
});
