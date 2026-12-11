// Rate-limit key for a client address. Pure function, no I/O.

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Key for per-client limits. An IPv4 address is used as is. An IPv6 address is reduced to its /64 prefix,
 * because one client usually holds a whole /64. An IPv4-mapped IPv6 address is keyed as the IPv4 address.
 * A missing or empty value is `"unknown"`, a bucket every such caller shares.
 * Only pass an address set by a proxy you trust, such as Cloudflare's `cf-connecting-ip`.
 */
export function clientAddressKey(address: string | null | undefined): string {
  const ip = (address ?? "").trim().toLowerCase().split("%")[0] ?? "";
  if (ip === "") return "unknown";
  if (!ip.includes(":")) return ip;
  const mapped = /^(?:0{0,4}:){0,5}(?::|0{0,4}:)?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped?.[1] && IPV4.test(mapped[1])) return mapped[1];
  const [head = "", tail] = ip.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const v4Groups = (right.at(-1) ?? left.at(-1) ?? "").includes(".") ? 1 : 0;
  const missing = tail === undefined ? 0 : 8 - v4Groups - left.length - right.length;
  const groups = [...left, ...Array<string>(Math.max(missing, 0)).fill("0"), ...right];
  const prefix = groups.slice(0, 4).map((group) => (Number.parseInt(group, 16) || 0).toString(16));
  while (prefix.length < 4) prefix.push("0");
  return `${prefix.join(":")}::/64`;
}
