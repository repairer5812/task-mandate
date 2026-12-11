import { describe, expect, it } from "vitest";
import { clientAddressKey } from "../src/index.js";

describe("clientAddressKey", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    [" 203.0.113.7 ", "203.0.113.7"],
    ["2001:db8:aaaa:bbbb::1", "2001:db8:aaaa:bbbb::/64"],
    ["2001:db8:aaaa:bbbb:1:2:3:4", "2001:db8:aaaa:bbbb::/64"],
    ["2001:0db8:AAAA:bbbb:ffff:ffff:ffff:ffff", "2001:db8:aaaa:bbbb::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["2001:db8:0:0::5", "2001:db8:0:0::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["::ffff:198.51.100.9", "198.51.100.9"],
    ["0:0:0:0:0:ffff:198.51.100.9", "198.51.100.9"],
    ["2001:db8:aaaa:bbbc::1", "2001:db8:aaaa:bbbc::/64"],
    ["", "unknown"],
    [null, "unknown"],
    [undefined, "unknown"],
  ])("%s -> %s", (input, want) => {
    expect(clientAddressKey(input)).toBe(want);
  });

  it("keeps different /64 networks apart", () => {
    expect(clientAddressKey("2001:db8:1:2::1")).not.toBe(clientAddressKey("2001:db8:1:3::1"));
  });
});
