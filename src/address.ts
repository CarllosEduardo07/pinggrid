/**
 * A ping can leave from a chosen address of this computer. It is part of the
 * address, "8.8.8.8 via 192.168.7.10", so the same host can be watched from
 * several networks at once.
 */
const VIA = /^(.+?)\s+via\s+(\S+)$/i;

/** Splits an address into where the ping goes and where it leaves from. */
export function splitSource(address: string): { base: string; source: string | null } {
  const match = address.match(VIA);
  return match ? { base: match[1], source: match[2] } : { base: address, source: null };
}

/** Adds the address of this computer to leave from. Web addresses cannot have one. */
export const withSource = (base: string, source: string | null) => (source && !isWeb(base) ? `${base} via ${source}` : base);

/** Reads a host without a port. Null when it is not one. */
function parseHost(text: string): string | null {
  const host = text.replace(/^\[(.+)\]$/, "$1");
  if (host.length > 253) return null;
  if (host.includes(":")) return /^[0-9a-f:.]+(%[\w.-]+)?$/.test(host) && host.split(":").length > 2 ? host : null;
  if (/^[\d.]+$/.test(host)) {
    const parts = host.split(".");
    return parts.length === 4 && parts.every((p) => p !== "" && p.length <= 3 && Number(p) <= 255)
      ? parts.map(Number).join(".")
      : null;
  }
  return /^[\p{L}\p{N}_]([\p{L}\p{N}_.-]*[\p{L}\p{N}_.])?$/u.test(host) && !host.includes("..") ? host : null;
}

/** Reads `host` or `host:port`, with brackets around IPv6. */
function parseHostPort(text: string): { host: string; port: number | null } | null {
  const withPort = text.match(/^(\[[^\]]+\]|[^:]+):(\d{1,5})$/);
  const host = parseHost(withPort ? withPort[1] : text);
  const port = withPort ? Number(withPort[2]) : null;
  if (!host || (port !== null && (port < 1 || port > 65535))) return null;
  return { host, port };
}

/** Links always put IPv6 in brackets; plain addresses only before a port. */
const joinPort = (host: string, port: number | null, link = false) => {
  const shown = host.includes(":") && (link || port !== null) ? `[${host}]` : host;
  return port === null ? shown : `${shown}:${port}`;
};

/**
 * Reads whatever the user typed or pasted ("ping 10.0.0.1 -t", a plain name,
 * "server:3389", "https://site.com/health") and returns what to watch, or
 * null when there is none. With a port, the app tests that port; a web
 * address is tested with a request, and must answer with a status below 400.
 * "8.8.8.8 via 192.168.7.10" leaves from that address of this computer.
 */
export function parseAddress(text: string): string | null {
  const { base, source } = splitSource(text.trim());
  if (source === null) return parseTarget(text);
  const [target, from] = [parseTarget(base), parseHost(source.toLowerCase())];
  if (!target || !from || isWeb(target) || !/^[\d.]+$|:/.test(from)) return null;
  return withSource(target, from);
}

function parseTarget(text: string): string | null {
  const typed = text.trim().replace(/^ping(\.exe)?\s+/i, "").replace(/(^|\s+)-t(?=\s|$)/gi, "").trim();
  const web = typed.match(/^(https?):\/\/([^/?#]+)([^#]*)/i);
  if (web) {
    const found = parseHostPort(web[2].replace(/^[^@]*@/, "").toLowerCase());
    // The path keeps its case: servers may tell /Status from /status.
    const path = web[3] === "/" ? "" : web[3];
    if (!found || /\s/.test(path)) return null;
    return `${web[1].toLowerCase()}://${joinPort(found.host, found.port, true)}${path}`;
  }
  let target = typed.toLowerCase();
  const url = target.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/);
  // Other kinds of links (ftp, rdp...) mean the computer.
  if (url) target = url[1].replace(/^[^@]*@/, "").replace(/:\d+$/, "");
  else target = target.replace(/\/$/, "");
  const found = parseHostPort(target);
  return found && joinPort(found.host, found.port);
}

export const isWeb = (address: string) => /^https?:\/\//.test(address);

/** Splits what `parseAddress` returns into the host and the port, if any. */
export function splitPort(address: string): { host: string; port: number | null } {
  if (isWeb(address)) return { host: hostOf(address), port: null };
  const { base } = splitSource(address);
  const match = base.match(/^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/);
  if (!match) return { host: base, port: null };
  return { host: match[1] ?? match[2], port: Number(match[3]) };
}

/** The computer behind any address. */
export function hostOf(address: string): string {
  const web = address.match(/^https?:\/\/([^/?#]+)/);
  if (!web) return splitPort(address).host;
  const authority = web[1].replace(/^[^@]*@/, "");
  return authority.match(/^\[([^\]]+)\]/)?.[1] ?? authority.replace(/:\d+$/, "");
}

/** A scan is refused above this many addresses. The app has the same limit. */
export const SCAN_MAX = 4096;

export const ipToNumber = (ip: string) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
export const numberToIp = (n: number) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join(".");
const isIpv4 = (text: string) => parseHost(text) === text && /^[\d.]+$/.test(text);

/**
 * Reads a range of IPv4 addresses to scan: "192.168.0.1-254",
 * "10.0.0.10-10.0.0.50", "192.168.1.0/24" or one address. A /24 or larger
 * leaves out the network and broadcast addresses. Null when it is not a
 * range, and "big" above SCAN_MAX addresses.
 */
export function parseRange(text: string): string[] | null | "big" {
  const value = text.trim().replace(/\s+/g, "");
  let first: number;
  let last: number;
  const cidr = value.match(/^([\d.]+)\/(\d{1,2})$/);
  const dash = value.match(/^([\d.]+)-([\d.]+)$/);
  if (cidr) {
    const bits = Number(cidr[2]);
    if (!isIpv4(cidr[1]) || bits > 32) return null;
    const size = 2 ** (32 - bits);
    first = Math.floor(ipToNumber(cidr[1]) / size) * size;
    last = first + size - 1;
    if (size >= 4) [first, last] = [first + 1, last - 1];
  } else if (dash) {
    if (!isIpv4(dash[1])) return null;
    first = ipToNumber(dash[1]);
    if (/^\d{1,3}$/.test(dash[2])) {
      if (Number(dash[2]) > 255) return null;
      last = first - (first % 256) + Number(dash[2]);
    } else if (isIpv4(dash[2])) last = ipToNumber(dash[2]);
    else return null;
  } else if (isIpv4(value)) first = last = ipToNumber(value);
  else return null;
  if (last < first) return null;
  if (last - first + 1 > SCAN_MAX) return "big";
  return Array.from({ length: last - first + 1 }, (_, i) => numberToIp(first + i));
}

/** The usual range around this computer: the same first three numbers. */
export const rangeAround = (ip: string) => `${ip.split(".").slice(0, 3).join(".")}.1-254`;

/**
 * The range to scan for a network of this computer: the whole network when
 * it fits the limit (192.168.0.0/24), otherwise the /24 around the address.
 */
export function networkRange(ip: string, prefix: number): string {
  if (prefix < 32 - Math.log2(SCAN_MAX) || prefix > 30) return rangeAround(ip);
  const size = 2 ** (32 - prefix);
  return `${numberToIp(Math.floor(ipToNumber(ip) / size) * size)}/${prefix}`;
}

/**
 * Several ranges separated by commas or semicolons, each read as
 * `parseRange` reads one. Addresses in more than one range count once.
 */
export function parseRanges(text: string): string[] | null | "big" {
  const parts = text.split(/[,;]/).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const all = new Set<string>();
  for (const part of parts) {
    const addresses = parseRange(part);
    if (addresses === null || addresses === "big") return addresses;
    for (const address of addresses) all.add(address);
    if (all.size > SCAN_MAX) return "big";
  }
  return [...all];
}
