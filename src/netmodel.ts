// What the network view knows about devices, without any screen code:
// guessing what a device is, naming it, comparing scans, ports, exports.

export interface Upnp {
  name?: string | null;
  maker?: string | null;
  model?: string | null;
  kind?: string | null;
  server?: string | null;
}

export interface WebInfo {
  port: number;
  secure: boolean;
  status: number;
  title?: string | null;
  server?: string | null;
}

/** As the app sends it (net::discover::Device). */
export interface Device {
  ip: string;
  ms: number | null;
  ttl: number | null;
  mac: string | null;
  vendor: string | null;
  privateMac: boolean;
  dns: string | null;
  netbios: string | null;
  workgroup: string | null;
  mdns: string | null;
  upnp: Upnp | null;
  /** The name its owner gave it, as it announces itself ("iPhone de Carlos"). */
  friendly?: string | null;
  /** The model it announces, such as "iPhone14,2". */
  model?: string | null;
  /** Services it announces with mDNS, such as "googlecast". */
  announces?: string[];
  services: number[];
  checked: boolean;
  web: WebInfo | null;
  thisPc: boolean;
  gateway: boolean;
  done: boolean;
}

export interface Network {
  name: string;
  description: string;
  kind: "wifi" | "ethernet" | "vpn" | "virtual" | "other";
  index?: number;
  ip: string;
  prefix: number;
  gateway: string | null;
  mac: string | null;
}

/**
 * The network a target belongs to, when the chosen address to leave from is
 * in another range of the same card. Windows then sends the ping straight to
 * the target, but the answer comes back through the router, which may drop it
 * because it never saw the question. Null when that is not the case.
 */
export function otherRangeOf(networks: Network[], source: string, target: string): Network | null {
  if (!/^[\d.]+$/.test(target)) return null;
  const inside = (n: Network) => {
    const size = 2 ** (32 - n.prefix);
    return Math.floor(toNumber(n.ip) / size) === Math.floor(toNumber(target) / size);
  };
  const from = networks.find((n) => n.ip === source);
  if (!from || inside(from)) return null;
  return networks.find((n) => n.index === from.index && inside(n)) ?? null;
}

/** Another network the app found (net::detect::Found). */
export interface FoundRange {
  range: string;
  gateway: string | null;
  how: "path" | "route" | "router";
  via: string | null;
  vpn: boolean;
}

export type PortState = "open" | "closed" | "filtered";
export type Range = [number, number];

export interface PortDetail {
  service?: string | null;
  title?: string | null;
  server?: string | null;
  banner?: string | null;
  status?: number;
}

/** A port check of one device. */
export interface PortReport {
  spec: string;
  open: number[];
  closed: Range[];
  filtered: Range[];
  /** Service names the app gave for open ports. */
  services: Record<number, string | null>;
  details: Record<number, PortDetail>;
  done: boolean;
  at: number;
}

export type DeviceKind =
  | "thisPc"
  | "router"
  | "network"
  | "windows"
  | "server"
  | "computer"
  | "mac"
  | "laptop"
  | "phone"
  | "tablet"
  | "printer"
  | "camera"
  | "tv"
  | "nas"
  | "smart"
  | "wifi"
  | "speaker"
  | "console"
  | "unknown";

export type Clue =
  | "thisPc"
  | "gateway"
  | "upnp"
  | "announce"
  | "model"
  | "port"
  | "vendor"
  | "name"
  | "privateMac"
  | "netbios"
  | "ttl"
  | "none";

export interface Guess {
  kind: DeviceKind;
  clue: Clue;
  /** The port, maker or name behind the guess. */
  detail?: string;
}

const has = (text: string | null | undefined, words: string[]) => {
  const lower = (text ?? "").toLowerCase();
  return words.some((word) => lower.includes(word));
};

const PRINTER_MAKERS = ["brother", "epson", "canon", "lexmark", "kyocera", "ricoh", "xerox", "konica", "zebra", "oki data", "sharp"];
const CAMERA_MAKERS = ["hikvision", "dahua", "axis communications", "reolink", "uniview", "amcrest", "hanwha", "vivotek", "ezviz", "foscam", "wyze"];
const TV_MAKERS = ["roku", "tcl", "vizio", "hisense", "nvidia", "lg electronics", "samsung electronics co.,ltd (tv)"];
const SPEAKER_MAKERS = ["sonos", "bose", "harman", "jbl"];
const CONSOLE_MAKERS = ["nintendo", "sony interactive", "valve"];
const NAS_MAKERS = ["synology", "qnap", "asustor", "western digital", "buffalo", "netgear storage", "terramaster"];
const SMART_MAKERS = [
  "espressif", "tuya", "shelly", "itead", "gree electric", "midea", "broadlink", "signify", "philips lighting",
  "lifx", "wiz ", "ring ", "ecobee", "nest labs", "sonoff", "amazon technologies", "chongqing fugui", "texas instruments",
  "silicon labs", "murata", "azurewave", "liteon", "particle", "sengled", "meross", "govee", "positivo tecnologia",
];
const NETWORK_MAKERS = [
  "ubiquiti", "mikrotik", "routerboard", "cisco", "aruba", "juniper", "netgear", "d-link", "tp-link", "zyxel",
  "intelbras", "tenda", "mercusys", "ruckus", "fortinet", "sophos", "draytek", "edimax", "linksys", "huawei technologies",
  "zte", "furukawa", "multilaser", "sagemcom", "technicolor", "arcadyan", "askey", "mitrastar", "nokia",
];
const PHONE_MAKERS = ["apple", "samsung", "motorola", "xiaomi", "oneplus", "oppo", "vivo mobile", "realme", "huawei device", "google", "nothing technology"];
const UPNP_KINDS: [string[], DeviceKind][] = [
  [["internetgatewaydevice"], "router"],
  [["wlanaccesspoint", "wfadevice"], "wifi"],
  [["printer"], "printer"],
  [["digitalsecuritycamera", "camera"], "camera"],
  [["mediarenderer", "dial", "tv"], "tv"],
  [["mediaserver", "nas"], "nas"],
];

/** Ports that alone tell what a device is. */
const PORT_KINDS: [number, DeviceKind][] = [
  [9100, "printer"],
  [631, "printer"],
  [515, "printer"],
  [554, "camera"],
  [37777, "camera"],
  [34567, "camera"],
  [62078, "phone"],
  [8008, "tv"],
  [8009, "tv"],
  [32400, "nas"],
  [8291, "network"],
];

/** What a model name says: "iPhone14,2", "MacBookPro18,1", "AppleTV6,2". */
function kindOfModel(model: string): DeviceKind | null {
  const lower = model.toLowerCase();
  if (lower.startsWith("iphone")) return "phone";
  if (lower.startsWith("ipad")) return "tablet";
  if (lower.startsWith("macbook")) return "laptop";
  if (/^(imac|macmini|macpro|mac\d|macstudio)/.test(lower)) return "mac";
  if (lower.startsWith("appletv") || has(lower, ["chromecast", "google tv", "bravia", "shield"])) return "tv";
  if (lower.startsWith("audioaccessory") || has(lower, ["google home", "nest mini", "nest audio", "home mini", "homepod", "echo"])) return "speaker";
  return null;
}

/** Services a device announces that tell what it is, strongest first. */
const ANNOUNCE_KINDS: [string, DeviceKind][] = [
  ["ipp", "printer"],
  ["printer", "printer"],
  ["androidtvremote2", "tv"],
  ["amzn-wplay", "tv"],
  ["googlecast", "tv"],
  ["sonos", "speaker"],
  ["spotify-connect", "speaker"],
  ["hap", "smart"],
];

/** A best guess of what the device is, with the clue it rests on. */
export function classify(device: Device, open: number[] = []): Guess {
  const ports = new Set([...device.services, ...open]);
  const vendor = device.vendor ?? device.upnp?.maker ?? "";
  const names = [device.mdns, device.netbios, device.dns, device.upnp?.name, device.friendly].join(" ");
  const announces = device.announces ?? [];
  if (device.thisPc) return { kind: "thisPc", clue: "thisPc" };
  if (device.gateway) return { kind: "router", clue: "gateway" };
  const model = device.model ? kindOfModel(device.model) : null;
  if (model) return { kind: model, clue: "model", detail: device.model ?? "" };
  for (const [words, kind] of UPNP_KINDS) {
    if (has(device.upnp?.kind, words)) return { kind, clue: "upnp", detail: device.upnp?.kind ?? "" };
  }
  for (const [service, kind] of ANNOUNCE_KINDS) {
    if (announces.includes(service)) return { kind, clue: "announce", detail: service };
  }
  for (const [port, kind] of PORT_KINDS) {
    if (ports.has(port)) return { kind, clue: "port", detail: String(port) };
  }
  if (has(names, ["ipad", "galaxy-tab", "galaxy tab", "tablet", "-tab-", "lenovo tab"])) return { kind: "tablet", clue: "name" };
  if (has(names, ["iphone", "android", "galaxy", "redmi", "moto-", "pixel", "celular", "smartphone"])) return { kind: "phone", clue: "name" };
  if (has(names, ["laptop", "notebook", "macbook", "ultrabook"])) return { kind: "laptop", clue: "name" };
  if (has(names, ["imac", "mac-mini", "macmini"])) return { kind: "mac", clue: "name" };
  if (has(names, ["xbox", "playstation", "ps4", "ps5", "nintendo", "steamdeck"])) return { kind: "console", clue: "name" };
  if (has(names, ["echo-", "alexa", "homepod", "google-home", "nest-mini", "soundbar"])) return { kind: "speaker", clue: "name" };
  if (has(names, ["extender", "repeater", "repetidor", "deco", "mesh", "access point", "-ap-", "unifi"])) return { kind: "wifi", clue: "name" };
  if (has(names, ["chromecast", "firetv", "fire-tv", "roku", "smart-tv", "smarttv", "bravia", "-tv", "tv-"])) return { kind: "tv", clue: "name" };
  if (has(vendor, CONSOLE_MAKERS)) return { kind: "console", clue: "vendor", detail: vendor };
  if (has(vendor, SPEAKER_MAKERS)) return { kind: "speaker", clue: "vendor", detail: vendor };
  if (has(vendor, PRINTER_MAKERS)) return { kind: "printer", clue: "vendor", detail: vendor };
  if (has(vendor, CAMERA_MAKERS)) return { kind: "camera", clue: "vendor", detail: vendor };
  if (has(vendor, NAS_MAKERS)) return { kind: "nas", clue: "vendor", detail: vendor };
  if (ports.has(3389) || ports.has(135)) {
    const server = ports.has(53) && (ports.has(88) || ports.has(389));
    return { kind: server ? "server" : "windows", clue: "port", detail: ports.has(3389) ? "3389" : "135" };
  }
  if (has(vendor, ["apple"]) && [22, 548, 5900, 445].some((p) => ports.has(p))) return { kind: "mac", clue: "vendor", detail: vendor };
  if (has(vendor, ["raspberry"])) return { kind: "computer", clue: "vendor", detail: vendor };
  if (has(vendor, TV_MAKERS)) return { kind: "tv", clue: "vendor", detail: vendor };
  if (has(vendor, SMART_MAKERS)) return { kind: "smart", clue: "vendor", detail: vendor };
  if (has(vendor, NETWORK_MAKERS)) {
    // Not the router, with a settings page: an access point or extender.
    const web = [80, 443, 8080].some((p) => ports.has(p));
    return { kind: web ? "wifi" : "network", clue: "vendor", detail: vendor };
  }
  if (ports.has(445) || ports.has(139) || device.netbios) return { kind: "windows", clue: "netbios" };
  if (ports.has(22)) return { kind: "computer", clue: "port", detail: "22" };
  if (has(vendor, PHONE_MAKERS) && ports.size === 0) return { kind: "phone", clue: "vendor", detail: vendor };
  if (device.privateMac) return { kind: "phone", clue: "privateMac" };
  if (device.ttl !== null && device.ttl > 128) return { kind: "network", clue: "ttl", detail: String(device.ttl) };
  return { kind: "unknown", clue: "none" };
}

/** The kind of system the TTL of a ping answer points to. */
export function systemOf(ttl: number | null): "osWindows" | "osUnix" | "osNetwork" | null {
  if (ttl === null) return null;
  if (ttl <= 64) return "osUnix";
  if (ttl <= 128) return "osWindows";
  return "osNetwork";
}

/** "printer.lan" → "printer"; keeps names that are only a domain. */
const shortDns = (name: string) => {
  const first = name.split(".")[0];
  return first && !/^\d+$/.test(first) ? first : name;
};

/** The friendliest name a device gave, or "" if none. */
export function nameOf(device: Device): string {
  return device.upnp?.name || device.netbios || device.mdns || (device.dns ? shortDns(device.dns) : "") || device.friendly || "";
}

const sameName = (a: string, b: string) => a.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "") === b.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** The name its owner gave the device, when it says more than nameOf. */
export function ownerNameOf(device: Device): string {
  const owner = device.friendly ?? "";
  return owner && !sameName(owner, nameOf(device)) ? owner : "";
}

/** How a device is remembered between scans: its MAC, or its address. */
export const keyOf = (device: { mac: string | null; ip: string }) => device.mac ?? `ip:${device.ip}`;

/** What the user wrote about a device, and when it was seen. */
export interface Known {
  key: string;
  ip: string;
  mac: string | null;
  name: string;
  vendor: string | null;
  kind: DeviceKind;
  comment: string;
  favorite: boolean;
  firstSeen: number;
  lastSeen: number;
}

export interface Inventory {
  version: 1;
  known: Record<string, Known>;
  /** The devices of the last finished scan of each range. */
  scans: Record<string, { at: number; keys: string[] }>;
  /** The range searched last, offered again next time. */
  lastRange?: string;
}

export const emptyInventory = (): Inventory => ({ version: 1, known: {}, scans: {} });

/** Reads network.json, which may be missing or from a newer version. */
export function readInventory(data: unknown): Inventory {
  const value = data as Partial<Inventory> | null;
  if (!value || value.version !== 1 || typeof value.known !== "object" || typeof value.scans !== "object") {
    return emptyInventory();
  }
  const lastRange = typeof value.lastRange === "string" ? value.lastRange : undefined;
  return { version: 1, known: { ...value.known }, scans: { ...value.scans }, lastRange };
}

/** At most this many devices are remembered; the oldest seen go first. */
const KNOWN_MAX = 2000;

/**
 * Records a finished scan. Returns what is new since the last scan of the
 * same range and who answered then but not now.
 */
export function recordScan(
  inventory: Inventory,
  range: string,
  devices: Device[],
  now: number,
): { fresh: Set<string>; gone: Known[] } {
  const before = inventory.scans[range];
  const seen = new Set(devices.map(keyOf));
  const fresh = new Set(before ? [...seen].filter((key) => !before.keys.includes(key)) : []);
  const gone = before
    ? before.keys.filter((key) => !seen.has(key)).flatMap((key) => (inventory.known[key] ? [inventory.known[key]] : []))
    : [];
  for (const device of devices) {
    const key = keyOf(device);
    const old = inventory.known[key];
    inventory.known[key] = {
      key,
      ip: device.ip,
      mac: device.mac,
      name: nameOf(device) || old?.name || "",
      vendor: device.vendor ?? old?.vendor ?? null,
      kind: classify(device).kind,
      comment: old?.comment ?? "",
      favorite: old?.favorite ?? false,
      firstSeen: old?.firstSeen ?? now,
      lastSeen: now,
    };
  }
  inventory.scans[range] = { at: now, keys: [...seen] };
  const all = Object.values(inventory.known);
  if (all.length > KNOWN_MAX) {
    all.sort((a, b) => a.lastSeen - b.lastSeen);
    for (const old of all.slice(0, all.length - KNOWN_MAX)) {
      if (!old.comment && !old.favorite) delete inventory.known[old.key];
    }
  }
  return { fresh, gone };
}

const toNumber = (ip: string) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);

export type Column = "name" | "ip" | "vendor" | "mac" | "kind" | "ms" | "ports";

/** Compares two devices by a column; empty values go last either way. */
export function compareBy(column: Column, nameFor: (d: Device) => string, kindFor: (d: Device) => string, portsFor: (d: Device) => number) {
  const value = (d: Device): string | number | null => {
    switch (column) {
      case "ip":
        return toNumber(d.ip);
      case "name":
        return nameFor(d).toLowerCase() || null;
      case "vendor":
        return d.vendor?.toLowerCase() ?? null;
      case "mac":
        return d.mac;
      case "kind":
        return kindFor(d);
      case "ms":
        return d.ms;
      case "ports":
        return portsFor(d);
    }
  };
  return (a: Device, b: Device, descending: boolean) => {
    const [x, y] = [value(a), value(b)];
    if (x === y) return toNumber(a.ip) - toNumber(b.ip);
    if (x === null) return 1;
    if (y === null) return -1;
    const order = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return descending ? -order : order;
  };
}

/**
 * Whether a device matches what the user typed in the filter. "porta:3389" or
 * "port:80,443" keeps devices with one of those ports open.
 */
export function matches(device: Device, query: string, extra: string[] = [], open: number[] = device.services): boolean {
  const words: string[] = [];
  for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const wanted = word.match(/^(?:portas?|ports?):(.*)$/);
    if (!wanted) {
      words.push(word);
      continue;
    }
    // Half typed, such as "porta:" or "porta:80-": no filter yet.
    const ports = portList(wanted[1]);
    if (ports && !open.some((port) => ports.has(port))) return false;
  }
  if (words.length === 0) return true;
  const text = [
    device.ip, device.mac, device.vendor, device.dns, device.netbios, device.workgroup, device.mdns,
    device.upnp?.name, device.upnp?.model, device.upnp?.maker, device.web?.title, ...open.map(String), ...extra,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return words.every((word) => text.includes(word));
}

/** How many ports the ranges hold. */
export const countPorts = (ranges: Range[]) => ranges.reduce((n, [a, b]) => n + b - a + 1, 0);

/** "1-21, 23, 25-79" with at most `max` parts, then "…". */
export function rangesText(ranges: Range[], max = 12): string {
  const parts = ranges.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`));
  return parts.length > max ? `${parts.slice(0, max).join(", ")}, …` : parts.join(", ");
}

/** How many ports a spec checks, or null when it is not valid. Same rules as the app. */
export function portCount(spec: string): number | null {
  if (spec === "quick") return 98;
  if (spec === "common") return 1235;
  if (spec === "all") return 65535;
  return portList(spec)?.size ?? null;
}

/** The ports of a list such as "80, 443, 8000-8100", or null when it is not one. */
export function portList(spec: string): Set<number> | null {
  const parts = spec.split(/[,; \n]+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const ports = new Set<number>();
  for (const part of parts) {
    const match = part.match(/^(\d{1,5})(?:-(\d{1,5}))?$/);
    if (!match) return null;
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    if (first < 1 || last > 65535 || last < first) return null;
    for (let port = first; port <= last; port++) ports.add(port);
  }
  return ports;
}

/** Ready-made lists for finding who has a kind of service open. */
export const PORT_SETS = {
  remote: "22, 23, 3389, 4899, 5900, 5938, 5985",
  web: "80, 443, 5000, 5001, 8000, 8080, 8081, 8443, 8888, 9090",
  files: "21, 139, 445, 548, 2049",
  printers: "515, 631, 9100",
  cameras: "554, 8554, 34567, 37777",
  databases: "1433, 1521, 3050, 3306, 5432, 6379, 27017",
} as const;

/** How many devices have each port open, the most common first. */
export function tallyPorts(lists: number[][]): [port: number, devices: number][] {
  const counts = new Map<number, number>();
  for (const list of lists) for (const port of new Set(list)) counts.set(port, (counts.get(port) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
}

/** A CSV cell: quoted when it holds separators, quotes or line breaks. */
const cell = (value: string) => (/[;"\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

/** Rows to CSV with ";" as Excel in Portuguese expects. */
export function toCsv(header: string[], rows: string[][]): string {
  return [header, ...rows].map((row) => row.map(cell).join(";")).join("\r\n") + "\r\n";
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A page that opens in any browser and prints well. */
export function toHtml(title: string, subtitle: string, header: string[], rows: string[][]): string {
  const head = header.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const body = rows.map((row) => `<tr>${row.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`).join("\n");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
body{font:14px "Segoe UI",system-ui,sans-serif;color:#101828;margin:32px}
h1{font-size:22px;margin:0 0 4px}p{color:#556175;margin:0 0 20px}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #dde2ea;vertical-align:top}
th{background:#eef1f5;font-weight:600}tr:nth-child(even) td{background:#f8f9fb}
td:nth-child(2),td:nth-child(4){font-family:Consolas,monospace}
</style></head><body>
<h1>${escapeHtml(title)}</h1><p>${escapeHtml(subtitle)}</p>
<table><thead><tr>${head}</tr></thead><tbody>
${body}
</tbody></table></body></html>
`;
}
