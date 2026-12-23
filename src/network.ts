import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { networkRange, parseRanges, SCAN_MAX } from "./address.ts";
import { h, help, label, modal, popMenu, tip } from "./dom.ts";
import { dateTime, replyTime } from "./format.ts";
import { hasKey, t, type Key } from "./i18n.ts";
import {
  classify,
  compareBy,
  countPorts,
  keyOf,
  matches,
  nameOf,
  ownerNameOf,
  PORT_SETS,
  portCount,
  portList,
  rangesText,
  readInventory,
  recordScan,
  systemOf,
  tallyPorts,
  toCsv,
  toHtml,
  type Column,
  type Device,
  type DeviceKind,
  type FoundRange,
  type Guess,
  type Inventory,
  type Known,
  type Network,
  type PortDetail,
  type PortReport,
  type Range,
} from "./netmodel.ts";
import type { Target } from "./types.ts";

/** What the network view needs from the rest of the app. */
export interface NetworkHost {
  saved(): Target[];
  save(targets: Target[], open: boolean): void;
  ping(address: string): void;
  close(): void;
  notify(text: string, tone: "good" | "warn" | "bad"): void;
}

interface NmapPort {
  port: number;
  state: string;
  service: string;
  version: string;
}
interface NmapResult {
  ports: NmapPort[];
  os: string | null;
  ignored: string | null;
}
type NmapState = { running: true } | { result: NmapResult } | { error: string };
interface Share {
  name: string;
  remark: string;
  kind: "disk" | "printer" | "other";
}
type SharesState = { loading: true } | { list: Share[] } | { error: string };

const glyph = {
  search: "\uE721",
  stop: "\uE71A",
  ports: "\uE71B",
  export: "\uE896",
  close: "\uE711",
  ping: "\uE768",
  save: "\uE734",
  saved: "\uE735",
  web: "\uE774",
  rdp: "\uE8A0",
  share: "\uE8B7",
  wake: "\uE7E8",
  copy: "\uE8C8",
  heart: "\uEB51",
  heartFill: "\uEB52",
  printer: "\uE749",
  more: "\uE712",
};

const KIND_GLYPH: Record<DeviceKind, string> = {
  thisPc: "\uE977",
  router: "\uE704",
  network: "\uE8CE",
  windows: "\uE977",
  server: "\uEE94",
  computer: "\uE977",
  mac: "\uE977",
  laptop: "\uE7F8",
  phone: "\uE8EA",
  tablet: "\uE70A",
  printer: "\uE749",
  camera: "\uE714",
  tv: "\uE7F4",
  nas: "\uEDA2",
  smart: "\uEA80",
  wifi: "\uE701",
  speaker: "\uE7F5",
  console: "\uE7FC",
  unknown: "\uE9CE",
};

/** One choice in the range list. */
interface RangeChoice {
  range: string;
  text: string;
  /** Part of "All ranges". */
  inAll: boolean;
}

/** Short tags in the list for services worth knowing at a glance. */
const BADGES: [number, string | Key][] = [
  [80, "Web"],
  [8080, "Web"],
  [8000, "Web"],
  [5000, "Web"],
  [443, "HTTPS"],
  [8443, "HTTPS"],
  [5001, "HTTPS"],
  [3389, "RDP"],
  [445, "badgeShare"],
  [22, "SSH"],
  [21, "FTP"],
  [23, "Telnet"],
  [5900, "VNC"],
  [9100, "badgePrinter"],
  [631, "badgePrinter"],
  [515, "badgePrinter"],
  [554, "badgeCamera"],
  [37777, "badgeCamera"],
  [34567, "badgeCamera"],
  [62078, "iPhone"],
  [8009, "Cast"],
  [4899, "Radmin"],
  [5938, "TeamViewer"],
  [53, "DNS"],
  [1883, "MQTT"],
  [5555, "ADB"],
  [32400, "Plex"],
  [7547, "TR-069"],
  [8291, "Winbox"],
  [548, "AFP"],
];

const WEB_PORTS: [number, boolean][] = [
  [80, false],
  [443, true],
  [8080, false],
  [8443, true],
  [8000, false],
  [5000, false],
  [5001, true],
];

const text = (value: string | Key) => (hasKey(value) ? t(value) : value);
const kindName = (kind: DeviceKind) => t(`kind_${kind}`);

/** A friendly name for a service, or the name the app gave. */
export function serviceLabel(name: string | null | undefined): string {
  if (!name) return t("svcUnknown");
  const key = `svc_${name}`;
  return hasKey(key) ? t(key) : name;
}

const PROFILES = ["quick", "common", "all", "custom"] as const;
type Profile = (typeof PROFILES)[number];

const SETS = Object.keys(PORT_SETS) as (keyof typeof PORT_SETS)[];
/** Ports offered as filters before "+n". */
const PORT_CHIPS = 8;

/** A search for who has some ports open: finds the devices, then checks them. */
interface Hunt {
  spec: string;
  /** Null when any open port counts. */
  ports: Set<number> | null;
  phase: "devices" | "ports" | "done";
  stopped: boolean;
  ended: number;
}

export class NetworkView {
  private readonly root: HTMLElement;
  private readonly host: NetworkHost;
  private ready: Promise<void> | null = null;

  private networks: Network[] = [];
  private found: FoundRange[] = [];
  private detecting = false;
  private inventory: Inventory = readInventory(null);
  private nmapExe: string | null = null;

  private readonly devices = new Map<string, Device>();
  private readonly rows = new Map<string, HTMLTableRowElement>();
  private readonly dirty = new Set<string>();
  private gone: Known[] = [];
  private fresh = new Set<string>();
  private readonly checked = new Set<string>();
  private selected: string | null = null;
  private sort: { column: Column; descending: boolean } = { column: "ip", descending: false };
  private query = "";
  private showGone = true;
  private frame = 0;

  private scan = { id: 0, buffer: null as (() => void)[] | null, running: false, range: "", started: 0, ended: 0 };
  private progress = { done: 0, total: 0, learning: 0 };
  private readonly reports = new Map<string, PortReport>();
  private ports = { id: 0, buffer: null as (() => void)[] | null, running: false, hosts: [] as string[], done: 0, total: 0 };
  /** Every port seen open since the search, whichever check saw it. */
  private readonly seenOpen = new Map<string, Set<number>>();
  private hunt: Hunt | null = null;
  /** In a port search, also list devices without those ports. */
  private huntAll = false;
  private readonly portFilter = new Set<number>();
  private allPortChips = false;
  private readonly shares = new Map<string, SharesState>();
  private readonly nmap = new Map<string, NmapState>();
  private nmapRun = { id: 0, buffer: null as (() => void)[] | null, ip: "" };
  private profile: Profile = "quick";
  private customPorts = "";
  private saveTimer = 0;
  private built = false;

  // Fixed parts of the screen.
  private readonly pick = h("select", { class: "net-pick" });
  private readonly range = h("input", { class: "net-range", autocomplete: "off", spellcheck: "false" });
  private readonly hint = h("p", { class: "net-hint" });
  private readonly portPick = h("select", { class: "net-port-pick" });
  private readonly portText = h("input", { class: "net-port-text mono", autocomplete: "off", spellcheck: "false", hidden: true });
  private readonly portRow = h("div", { class: "net-port-row", role: "group", hidden: true });
  private readonly services = h("input", { type: "checkbox", checked: true });
  private readonly go = h("button", { class: "primary net-go", type: "submit" });
  private readonly filter = h("input", { type: "search", class: "net-filter", autocomplete: "off", spellcheck: "false" });
  private readonly bar = h("div", { class: "net-progress", hidden: true }, h("span"));
  private readonly status = h("p", { class: "net-status", role: "status" });
  private readonly chips = h("div", { class: "net-chips" });
  private readonly head = h("tr");
  private readonly body = h("tbody");
  private readonly empty = h("div", { class: "net-empty" });
  private readonly detail = h("aside", { class: "net-detail", hidden: true, tabindex: -1 });
  private readonly error = h("p", { class: "error net-error", role: "alert" });

  constructor(root: HTMLElement, host: NetworkHost) {
    this.root = root;
    this.host = host;
  }

  get isOpen() {
    return !this.root.hidden;
  }

  async open() {
    this.root.hidden = false;
    this.ready ??= this.setup();
    await this.ready;
    this.refreshSaved();
    if (!this.selected) this.range.focus();
  }

  close() {
    this.root.hidden = true;
  }

  /** Esc closes the details first, then the view. */
  escape(): boolean {
    if (!this.isOpen) return false;
    if (document.querySelector(".pop-menu:popover-open")) return false;
    if (this.selected) this.select(null);
    else this.host.close();
    return true;
  }

  /** The saved addresses changed: their marks in the list follow. */
  refreshSaved() {
    if (!this.built) return;
    for (const ip of this.devices.keys()) this.dirty.add(ip);
    this.schedule();
    if (this.selected) this.renderDetail();
  }

  // Start

  private async setup() {
    this.wire();
    this.build();
    await Promise.all([
      listen<{ id: number; device: Device }>("net-device", this.accept(this.scan, ({ device }) => this.onDevice(device))),
      listen<{ id: number; done: number; total: number; learning: number }>(
        "net-progress",
        this.accept(this.scan, (p) => {
          this.progress = p;
          this.renderStatus();
        }),
      ),
      listen<{ id: number; stopped: boolean }>("net-end", this.accept(this.scan, ({ stopped }) => this.onScanEnd(stopped))),
      listen<{ id: number; ip: string; port: number; service: string | null }>(
        "ports-open",
        this.accept(this.ports, ({ ip, port, service }) => this.onPortOpen(ip, port, service)),
      ),
      listen<{ id: number; ip: string; open: number[]; closed: Range[]; filtered: Range[] }>(
        "ports-host",
        this.accept(this.ports, (p) => this.onPortHost(p.ip, p.open, p.closed, p.filtered)),
      ),
      listen<{ id: number; ip: string; port: number; detail: PortDetail }>(
        "ports-detail",
        this.accept(this.ports, ({ ip, port, detail }) => this.onPortDetail(ip, port, detail)),
      ),
      listen<{ id: number; done: number; total: number }>(
        "ports-progress",
        this.accept(this.ports, ({ done, total }) => {
          Object.assign(this.ports, { done, total });
          this.renderPortsProgress();
        }),
      ),
      listen<{ id: number; stopped: boolean }>("ports-end", this.accept(this.ports, ({ stopped }) => this.onPortsEnd(stopped))),
      listen<{ id: number; ip: string; result?: NmapResult; error?: string }>(
        "nmap-end",
        this.accept(this.nmapRun, ({ ip, result, error }) => {
          this.nmap.set(ip, result ? { result } : { error: error ?? "" });
          if (this.selected === ip) this.renderDetail();
        }),
      ),
    ]);
    const [networks, stored, nmapExe] = await Promise.all([
      invoke<Network[]>("net_networks"),
      invoke<unknown>("net_load"),
      invoke<string | null>("nmap_path"),
    ]);
    this.networks = networks;
    this.inventory = readInventory(stored);
    this.nmapExe = nmapExe;
    this.renderNetworks();
    this.renderAll();
    void this.detect();
  }

  /** Looks for networks beyond this computer's own, without holding the screen. */
  private async detect() {
    this.detecting = true;
    this.renderPick();
    try {
      this.found = await invoke<FoundRange[]>("net_detect");
    } catch {
      this.found = [];
    }
    this.detecting = false;
    this.renderPick();
    this.renderStatus();
  }

  /** Events of one run: kept until the app says which run is ours. */
  private accept<T extends { id: number }>(run: { id: number; buffer: (() => void)[] | null }, handle: (payload: T) => void) {
    return ({ payload }: { payload: T }) => {
      if (run.buffer) run.buffer.push(() => payload.id === run.id && handle(payload));
      else if (payload.id === run.id) handle(payload);
    };
  }

  private async begin(run: { id: number; buffer: (() => void)[] | null }, call: () => Promise<number>) {
    run.buffer = [];
    try {
      run.id = await call();
    } finally {
      const waiting = run.buffer ?? [];
      run.buffer = null;
      for (const replay of waiting) replay();
    }
  }

  // The fixed screen

  /** Listeners on the parts that live as long as the view. */
  private wire() {
    this.pick.addEventListener("change", () => {
      const value = this.pick.value;
      if (value === "custom") {
        this.range.select();
      } else {
        this.range.value = value === "all" ? this.allRanges() : value;
        this.error.textContent = "";
      }
      this.range.focus();
    });
    this.range.addEventListener("input", () => {
      this.error.textContent = "";
      this.matchPick();
    });
    this.portPick.addEventListener("change", () => {
      this.error.textContent = "";
      this.portText.hidden = this.portPick.value !== "custom";
      if (!this.portText.hidden) this.portText.focus();
    });
    this.portText.addEventListener("input", () => (this.error.textContent = ""));
    this.filter.addEventListener("input", () => {
      this.query = this.filter.value;
      this.renderTable(true);
    });
    this.detail.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        this.select(null);
      }
    });
  }

  /** Puts the texts in the current language, after a change in the settings. */
  retranslate() {
    if (!this.built) return;
    this.build();
    this.renderPick();
    for (const ip of this.devices.keys()) this.dirty.add(ip);
    this.renderAll();
  }

  private build() {
    this.built = true;
    this.head.replaceChildren();
    const form = h(
      "form",
      { class: "net-form", submit: (event: Event) => this.submit(event) },
      this.pick,
      this.range,
      this.portPick,
      this.portText,
      h(
        "span",
        { class: "net-services" },
        h("label", { class: "check" }, this.services, h("span", {}, t("netServices"))),
        help(t("netServicesHelp"), t("netServices")),
      ),
      this.go,
    );
    const chosen = this.portPick.value;
    this.portPick.replaceChildren(
      h("option", { value: "" }, t("huntNone")),
      h(
        "optgroup",
        { label: t("huntGroup") },
        ...SETS.map((set) => h("option", { value: set }, t(`hunt_${set}`))),
        h("option", { value: "quick" }, t("huntQuick", { n: portCount("quick")! })),
        h("option", { value: "common" }, t("huntCommon", { n: portCount("common")! })),
        h("option", { value: "custom" }, t("huntCustom")),
      ),
    );
    this.portPick.value = chosen;
    label(this.portPick, "huntPick");
    tip(this.portPick, t("tip_hunt"));
    label(this.portText, "netCustomPorts");
    this.portText.placeholder = "3389, 8000-8100";
    label(this.portRow, "huntFilter");
    label(this.pick, "netPick");
    tip(this.pick, t("tip_range"));
    label(this.range, "netRange");
    this.range.placeholder = "192.168.0.0/24";
    this.hint.textContent = t("netRangeHint");
    this.filter.placeholder = t("netFilter");
    label(this.filter, "netFilter");
    const allPorts = h("button", { class: "quiet net-tool", type: "button" }, h("i", { class: "glyph" }, glyph.ports), h("span", {}, t("netPortsAll")));
    tip(allPorts, t("netPortsAllHelp"));
    allPorts.addEventListener("click", () => this.portsForAll(allPorts));
    const exportButton = h("button", { class: "quiet net-tool", type: "button" }, h("i", { class: "glyph" }, glyph.export), h("span", {}, t("netExport")));
    exportButton.addEventListener("click", () =>
      popMenu(exportButton, [
        { icon: "\uE9F9", text: t("netExportCsv"), run: () => void this.export(false) },
        { icon: "\uE774", text: t("netExportHtml"), run: () => void this.export(true) },
      ]),
    );
    const close = h("button", { class: "icon", type: "button", click: () => this.host.close() }, glyph.close);
    label(close, "netClose");

    const columns: [Column | "sel" | "fav", Key | ""][] = [
      ["sel", ""],
      ["kind", "colKind"],
      ["name", "colName"],
      ["ip", "colIp"],
      ["vendor", "colVendor"],
      ["mac", "colMac"],
      ["ports", "colServices"],
      ["ms", "colMs"],
      ["fav", ""],
    ];
    const all = h("input", { type: "checkbox" });
    label(all, "netCheckAll");
    all.addEventListener("change", () => {
      for (const device of this.visible()) {
        if (all.checked && !this.isSaved(device.ip)) this.checked.add(device.ip);
        else this.checked.delete(device.ip);
      }
      this.refreshSaved();
      this.renderChips();
    });
    for (const [column, key] of columns) {
      if (column === "sel") {
        this.head.append(h("th", { class: "sel" }, all));
        continue;
      }
      if (column === "fav") {
        this.head.append(h("th", { class: "fav" }));
        continue;
      }
      const button = h("button", { type: "button", class: "sort", click: () => this.sortBy(column) }, key ? t(key) : "");
      if (column === "kind") {
        button.textContent = "";
        button.append(h("span", { class: "sr-only" }, t("colKind")));
        label(button, "colKind");
      }
      tip(button, t(column === "ports" ? "tip_services" : `tip_${column}`));
      const cell = h("th", { class: `col-${column}`, "data-column": column }, button);
      if (column === "ports") cell.append(help(t("tip_services"), t("colServices")));
      this.head.append(cell);
    }

    this.root.replaceChildren(
      h(
        "header",
        { class: "net-bar" },
        h("h2", { class: "net-title" }, t("netTitle")),
        h("div", { class: "net-query" }, form, this.hint),
        close,
        this.error,
      ),
      this.bar,
      h(
        "div",
        { class: "net-line" },
        this.status,
        this.chips,
        h("div", { class: "net-tools" }, this.filter, allPorts, exportButton),
        this.portRow,
      ),
      h(
        "div",
        { class: "net-body" },
        h(
          "div",
          { class: "net-table-wrap" },
          h("table", { class: "net-table" }, h("thead", {}, this.head), this.body),
          this.empty,
        ),
        this.detail,
      ),
    );
  }

  /** The first time: the last range searched, or this computer's network. */
  private renderNetworks() {
    const first = this.networks[0];
    this.range.value = this.inventory.lastRange || (first ? networkRange(first.ip, first.prefix) : "");
    this.renderPick();
  }

  /** Every range on offer: this computer's networks, then the others found. */
  private choices(): { own: RangeChoice[]; found: RangeChoice[] } {
    const seen = new Set<string>();
    const own: RangeChoice[] = [];
    for (const n of this.networks) {
      const range = networkRange(n.ip, n.prefix);
      if (seen.has(range)) continue;
      seen.add(range);
      const card = n.kind === "vpn" ? ` (${t("netCardVpn")})` : n.kind === "virtual" ? ` (${t("netCardVirtual")})` : "";
      // A VPN's own network and virtual machines' are seldom what is meant.
      own.push({ range, text: `${n.name}${card} · ${range}`, inAll: n.kind !== "vpn" && n.kind !== "virtual" });
    }
    const found: RangeChoice[] = [];
    for (const f of this.found) {
      if (seen.has(f.range)) continue;
      seen.add(f.range);
      const how =
        f.how === "route"
          ? f.vpn
            ? t("netViaVpn", { card: f.via ?? "" })
            : t("netViaRoute", { card: f.via ?? "?" })
          : t(f.how === "path" ? "netViaPath" : "netViaRouter", { ip: f.gateway ?? "" });
      found.push({ range: f.range, text: `${f.range} · ${how}`, inAll: true });
    }
    return { own, found };
  }

  private allRanges(): string {
    const { own, found } = this.choices();
    return [...own, ...found]
      .filter((c) => c.inAll)
      .map((c) => c.range)
      .join(", ");
  }

  /** The list of ranges, keeping the choice that matches the typed range. */
  private renderPick() {
    const { own, found } = this.choices();
    const option = (c: RangeChoice) => h("option", { value: c.range }, c.text);
    const groups: HTMLElement[] = [];
    if (own.length) groups.push(h("optgroup", { label: t("netGroupOwn") }, ...own.map(option)));
    if (found.length) groups.push(h("optgroup", { label: t("netGroupFound") }, ...found.map(option)));
    else if (this.detecting) groups.push(h("option", { disabled: true, value: "" }, t("netDetecting")));
    const all = [...own, ...found].filter((c) => c.inAll).length;
    if (all > 1) groups.push(h("option", { value: "all" }, t("netAllRanges", { n: all })));
    groups.push(h("option", { value: "custom" }, t("netCustomRange")));
    this.pick.replaceChildren(...groups);
    this.matchPick();
  }

  private matchPick() {
    const typed = this.range.value.trim().replace(/\s*,\s*/g, ", ");
    const values = [...this.pick.options].filter((o) => !o.disabled).map((o) => o.value);
    if (typed && values.includes(typed)) this.pick.value = typed;
    else if (typed && values.includes("all") && typed === this.allRanges()) this.pick.value = "all";
    else this.pick.value = "custom";
  }

  private renderAll() {
    this.renderStatus();
    this.renderChips();
    this.renderHead();
    this.renderTable(true);
    this.renderDetail();
  }

  // Scanning

  private async submit(event: Event) {
    event.preventDefault();
    if (this.scan.running) {
      void invoke("net_scan_stop");
      return;
    }
    if (this.hunt?.phase === "ports") {
      void invoke("net_ports_stop");
      return;
    }
    const range = this.range.value.trim().replace(/\s*[,;]\s*/g, ", ").replace(/,\s*$/, "");
    const addresses = parseRanges(range);
    if (addresses === null || addresses === "big") {
      this.error.textContent = addresses === null ? t("scanInvalid") : t("scanTooBig", { n: SCAN_MAX });
      this.range.focus();
      return;
    }
    const picked = this.portPick.value;
    const spec = picked === "custom" ? this.portText.value.trim() : picked in PORT_SETS ? PORT_SETS[picked as keyof typeof PORT_SETS] : picked;
    if (picked && portCount(spec) === null) {
      this.error.textContent = t("netPortsInvalid");
      this.portText.focus();
      return;
    }
    if (this.ports.running) {
      // A check of the old list: nobody is waiting for it any more.
      void invoke("net_ports_stop");
      Object.assign(this.ports, { id: 0, running: false, hosts: [] });
    }
    this.hunt = picked ? { spec, ports: portList(spec), phase: "devices", stopped: false, ended: 0 } : null;
    this.huntAll = false;
    this.portFilter.clear();
    this.allPortChips = false;
    this.seenOpen.clear();
    this.range.value = range;
    this.error.textContent = "";
    this.devices.clear();
    this.rows.clear();
    this.body.replaceChildren();
    this.gone = [];
    this.fresh = new Set();
    this.checked.clear();
    this.reports.clear();
    this.shares.clear();
    this.select(null);
    Object.assign(this.scan, { running: true, range, started: Date.now(), ended: 0 });
    this.progress = { done: 0, total: addresses.length, learning: 0 };
    this.inventory.lastRange = range;
    this.renderAll();
    try {
      await this.begin(this.scan, () => invoke<number>("net_scan", { addresses, services: this.services.checked, ports: this.hunt?.spec ?? null }));
    } catch (failure) {
      this.scan.running = false;
      this.hunt = null;
      this.error.textContent = String(failure) === "scanSize" ? t("scanTooBig", { n: SCAN_MAX }) : String(failure);
      this.renderAll();
    }
  }

  private onDevice(device: Device) {
    const first = !this.devices.has(device.ip);
    this.devices.set(device.ip, device);
    this.dirty.add(device.ip);
    if (first) this.renderChips();
    this.schedule();
    if (this.selected === device.ip) this.renderDetail();
  }

  private onScanEnd(stopped: boolean) {
    this.scan.running = false;
    this.scan.ended = Date.now();
    if (!stopped) {
      const { fresh, gone } = recordScan(this.inventory, this.scan.range, [...this.devices.values()], Date.now());
      this.fresh = fresh;
      this.gone = gone.filter((known) => !this.devices.has(known.ip) || keyOf(this.devices.get(known.ip)!) !== known.key);
    }
    this.persist();
    const { hunt } = this;
    if (hunt) {
      const hosts = [...this.devices.keys()];
      if (stopped || hosts.length === 0) Object.assign(hunt, { phase: "done", stopped, ended: Date.now() });
      else void this.checkPorts(hosts, hunt.spec, true);
    }
    for (const ip of this.devices.keys()) this.dirty.add(ip);
    this.renderAll();
  }

  private renderStatus() {
    const found = this.devices.size;
    const { done, total, learning } = this.progress;
    const { hunt } = this;
    const checking = !this.scan.running && this.ports.running && (this.ports.hosts.length > 1 || hunt?.phase === "ports");
    const percent = this.ports.total ? Math.round((this.ports.done / this.ports.total) * 100) : 0;
    const busy = this.scan.running || hunt?.phase === "ports";
    this.go.replaceChildren(
      h("i", { class: "glyph" }, busy ? glyph.stop : glyph.search),
      h("span", {}, t(busy ? "scanStop" : "netScan")),
    );
    for (const field of [this.range, this.pick, this.portPick, this.portText]) field.disabled = busy;
    this.bar.hidden = !this.scan.running && !checking;
    const fill = this.bar.firstElementChild as HTMLElement;
    fill.style.width = `${checking ? percent : total ? Math.round((done / total) * 100) : 0}%`;
    this.bar.classList.toggle("learning", this.scan.running && done >= total);
    if (this.scan.running) {
      const parts = [t("netProgress", { done, total, found })];
      if (learning > 0) parts.push(t("netLearning", { n: learning }));
      this.status.textContent = parts.join(" · ");
    } else if (checking) {
      const parts = [t("netPortsAllProgress", { percent, n: this.ports.hosts.length })];
      if (hunt?.phase === "ports") parts.push(t("huntSoFar", { n: this.huntCount() }));
      this.status.textContent = parts.join(" · ");
    } else if (hunt?.phase === "done") {
      const seconds = Math.max(1, Math.round((hunt.ended - this.scan.started) / 1000));
      this.status.textContent = t(hunt.stopped ? "huntStopped" : "huntDone", { n: this.huntCount(), total: found, seconds });
    } else if (this.scan.ended) {
      const seconds = Math.max(1, Math.round((this.scan.ended - this.scan.started) / 1000));
      this.status.textContent = t("netDone", { found, seconds });
    } else {
      const more = this.choices().found.length;
      this.status.textContent = more > 0 ? t("netIntroMore", { n: more }) : this.networks.length ? t("netIntro") : t("netNoNetwork");
    }
  }

  private renderChips() {
    const chips: HTMLElement[] = [];
    if (this.fresh.size > 0) chips.push(h("span", { class: "net-chip fresh" }, t("netFresh", { n: this.fresh.size })));
    if (this.gone.length > 0) {
      const toggle = h(
        "button",
        { type: "button", class: `net-chip gone${this.showGone ? " on" : ""}`, "aria-pressed": String(this.showGone) },
        t("netGone", { n: this.gone.length }),
      );
      toggle.title = t("netGoneHelp");
      toggle.addEventListener("click", () => {
        this.showGone = !this.showGone;
        this.renderChips();
        this.renderTable(true);
      });
      chips.push(toggle);
    }
    const marked = [...this.checked].filter((ip) => this.devices.has(ip) && !this.isSaved(ip));
    if (marked.length > 0) {
      chips.push(
        h(
          "button",
          { type: "button", class: "net-chip action", click: () => this.saveMarked(marked) },
          h("i", { class: "glyph" }, glyph.save),
          t("scanSaveN", { n: marked.length }),
        ),
      );
    }
    this.chips.replaceChildren(...chips);
  }

  // The list

  private schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.renderTable(false);
    });
  }

  private guess(device: Device): Guess {
    return classify(device, this.reports.get(device.ip)?.open);
  }

  private openPorts(device: Device): number[] {
    return [...new Set([...device.services, ...(this.seenOpen.get(device.ip) ?? [])])].sort((a, b) => a - b);
  }

  /** The open ports the current port search is about; all of them without one. */
  private hits(device: Device): number[] {
    const wanted = this.hunt?.ports;
    const open = this.openPorts(device);
    return wanted ? open.filter((port) => wanted.has(port)) : open;
  }

  private huntCount() {
    return [...this.devices.values()].filter((d) => this.hits(d).length > 0).length;
  }

  /** Whether the port search hides this device. */
  private huntedOut(device: Device) {
    return this.hunt !== null && !this.huntAll && this.hits(device).length === 0;
  }

  private known(device: Device): Known | undefined {
    return this.inventory.known[keyOf(device)];
  }

  private isSaved(ip: string) {
    return this.host.saved().some((s) => s.address === ip);
  }

  private visible(): Device[] {
    const kinds = (d: Device) => [kindName(this.guess(d).kind), this.known(d)?.comment ?? ""];
    return [...this.devices.values()].filter((d) => {
      if (this.huntedOut(d)) return false;
      const open = this.openPorts(d);
      if (this.portFilter.size > 0 && !open.some((port) => this.portFilter.has(port))) return false;
      return matches(d, this.query, kinds(d), open);
    });
  }

  /** A short name for a port: "RDP", or what the app calls the service. */
  private portName(port: number): string {
    const badge = BADGES.find(([p]) => p === port)?.[1];
    if (badge) return text(badge);
    for (const report of this.reports.values()) if (report.services[port]) return report.services[port]!;
    return "";
  }

  /** The ports open in the list, each one a filter. */
  private renderPortRow() {
    const lists = [...this.devices.values()].filter((d) => !this.huntedOut(d)).map((d) => this.hits(d));
    const counts = tallyPorts(lists);
    this.portRow.hidden = this.devices.size === 0 || (counts.length === 0 && !this.hunt);
    if (this.portRow.hidden) return;
    const focused = this.portRow.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.chip : undefined;
    const chip = (id: string, on: boolean | null, run: () => void, ...content: (Node | string)[]) => {
      const made = h("button", { type: "button", class: `port-chip${on ? " on" : ""}`, "data-chip": id, click: () => { run(); this.renderTable(true); } }, ...content);
      if (on !== null) made.setAttribute("aria-pressed", String(on));
      return made;
    };
    const chips: HTMLElement[] = [];
    if (this.hunt) chips.push(chip("hunt", !this.huntAll, () => (this.huntAll = !this.huntAll), t("huntOnly")));
    if (counts.length > 0) chips.push(h("span", { class: "port-row-title" }, t("huntFilter")));
    counts.forEach(([port, devices], i) => {
      const on = this.portFilter.has(port);
      if (i >= PORT_CHIPS && !this.allPortChips && !on) return;
      const name = this.portName(port);
      const toggle = () => void (on ? this.portFilter.delete(port) : this.portFilter.add(port));
      const made = chip(String(port), on, toggle, h("b", { class: "mono" }, String(port)), name ? h("span", {}, name) : "", h("span", { class: "count" }, String(devices)));
      made.title = t("huntPortTip", { port, n: devices });
      chips.push(made);
    });
    // A chosen port that nobody has open any more can still be turned off.
    for (const port of this.portFilter) {
      if (!counts.some(([p]) => p === port)) chips.push(chip(String(port), true, () => this.portFilter.delete(port), h("b", { class: "mono" }, String(port)), h("span", { class: "count" }, "0")));
    }
    if (counts.length > PORT_CHIPS) {
      chips.push(chip("more", null, () => (this.allPortChips = !this.allPortChips), this.allPortChips ? t("huntFewer") : `+${counts.length - PORT_CHIPS}`));
    }
    if (this.portFilter.size > 0) chips.push(chip("clear", null, () => this.portFilter.clear(), t("huntClear")));
    this.portRow.replaceChildren(...chips);
    if (focused) this.portRow.querySelector<HTMLElement>(`[data-chip="${focused}"]`)?.focus();
  }

  private sortBy(column: Column) {
    this.sort = { column, descending: this.sort.column === column ? !this.sort.descending : false };
    this.renderHead();
    this.renderTable(true);
  }

  private renderHead() {
    for (const th of this.head.querySelectorAll<HTMLElement>("th[data-column]")) {
      const on = th.dataset.column === this.sort.column;
      if (on) th.setAttribute("aria-sort", this.sort.descending ? "descending" : "ascending");
      else th.removeAttribute("aria-sort");
    }
  }

  private renderTable(all: boolean) {
    if (all) for (const ip of this.devices.keys()) this.dirty.add(ip);
    for (const ip of this.dirty) {
      const device = this.devices.get(ip);
      if (!device) continue;
      let row = this.rows.get(ip);
      if (!row) {
        row = h("tr", { tabindex: 0, "data-ip": ip });
        row.addEventListener("click", (event) => {
          if ((event.target as HTMLElement).closest("input, button")) return;
          this.select(ip);
        });
        row.addEventListener("keydown", (event) => {
          if (event.target !== row) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            this.select(ip);
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const next = (event.key === "ArrowDown" ? row!.nextElementSibling : row!.previousElementSibling) as HTMLElement | null;
            next?.focus();
          }
        });
        this.rows.set(ip, row);
      }
      this.fillRow(row, device);
    }
    this.dirty.clear();

    const kindFor = (d: Device) => kindName(this.guess(d).kind);
    const compare = compareBy(this.sort.column, (d) => this.known(d)?.name || nameOf(d), kindFor, (d) => this.openPorts(d).length);
    const shown = new Set(this.visible().map((d) => d.ip));
    const ordered = [...this.devices.values()].sort((a, b) => compare(a, b, this.sort.descending));
    const rows: HTMLTableRowElement[] = [];
    for (const device of ordered) {
      const row = this.rows.get(device.ip)!;
      row.hidden = !shown.has(device.ip);
      rows.push(row);
    }
    // Who is gone has no open ports to show.
    const byPort = this.portFilter.size > 0 || (this.hunt !== null && !this.huntAll);
    if (this.showGone && !byPort) rows.push(...this.gone.filter((k) => matchesKnown(k, this.query)).map((k) => this.goneRow(k)));
    // Moving rows keeps their focus; only add what changed place.
    rows.forEach((row, i) => {
      if (this.body.children[i] !== row) this.body.insertBefore(row, this.body.children[i] ?? null);
    });
    while (this.body.children.length > rows.length) this.body.lastElementChild!.remove();
    this.renderPortRow();
    this.renderEmpty(shown.size + (rows.length - ordered.length));
  }

  private fillRow(row: HTMLTableRowElement, device: Device) {
    const guess = this.guess(device);
    const known = this.known(device);
    const saved = this.isSaved(device.ip);
    const key = keyOf(device);
    const name = known?.name && !nameOf(device) ? known.name : nameOf(device);
    row.classList.toggle("selected", this.selected === device.ip);
    row.classList.toggle("fresh", this.fresh.has(key));

    const box = h("input", { type: "checkbox", checked: this.checked.has(device.ip), disabled: saved });
    box.setAttribute("aria-label", saved ? t("scanSaved") : t("netCheck", { ip: device.ip }));
    box.addEventListener("change", () => {
      if (box.checked) this.checked.add(device.ip);
      else this.checked.delete(device.ip);
      this.renderChips();
    });

    const badges: HTMLElement[] = [];
    if (device.thisPc) badges.push(h("b", { class: "tag you" }, t("netYou")));
    if (device.gateway) badges.push(h("b", { class: "tag" }, t("netGateway")));
    if (this.fresh.has(key)) badges.push(h("b", { class: "tag fresh" }, t("netNew")));
    const owner = ownerNameOf(device);
    const model = device.model && !/^[\w-]+\d+,\d+$/.test(device.model) ? device.model : null;
    const second = [device.upnp?.model ?? model, device.dns && device.dns !== name ? device.dns : null, device.web?.title, known?.comment]
      .filter(Boolean)
      .slice(0, owner ? 1 : 2)
      .join(" · ");

    const pinging = device.ms !== null;
    const dot = h("span", { class: `net-dot${pinging ? " ok" : device.done ? " quiet" : " wait"}` });
    tip(dot, pinging ? t("netDotPing") : t("netDotArp"));

    const favorite = h("button", { type: "button", class: `icon fav${known?.favorite ? " on" : ""}` }, known?.favorite ? glyph.heartFill : glyph.heart);
    label(favorite, known?.favorite ? "netUnfavorite" : "netFavorite");
    favorite.addEventListener("click", () => this.toggleFavorite(device));

    const clue = this.clueText(guess);
    const kindIcon = tip(h("i", { class: `glyph kind-${guess.kind}` }, KIND_GLYPH[guess.kind]), `${kindName(guess.kind)}${clue ? ` · ${clue}` : ""}`);
    const kindCell = h("td", { class: "col-kind" }, dot, kindIcon);
    const ports = this.openPorts(device);
    const report = this.reports.get(device.ip);
    row.replaceChildren(
      h("td", { class: "sel" }, box),
      kindCell,
      h(
        "td",
        { class: "col-name" },
        h("div", { class: "name-line" }, h("strong", {}, name || t("netNoName")), ...badges),
        owner ? h("div", { class: "owner" }, h("i", { class: "glyph" }, "\uE77B"), h("span", {}, owner)) : "",
        second ? h("div", { class: "sub" }, second) : "",
      ),
      h("td", { class: "col-ip mono" }, device.ip, saved ? h("i", { class: "glyph saved-mark", title: t("scanSaved") }, glyph.saved) : ""),
      h("td", { class: "col-vendor" }, device.vendor ?? (device.privateMac ? t("netPrivateMac") : device.mac ? "—" : "")),
      h("td", { class: "col-mac mono" }, device.mac ?? "—"),
      h("td", { class: "col-ports" }, ...(this.hunt || this.portFilter.size > 0 ? this.numberBadges(this.hits(device)) : this.badges(ports)), report && !report.done ? h("span", { class: "spinner", title: t("netPortsRunning") }) : ""),
      h("td", { class: "col-ms" }, device.ms === null ? "—" : replyTime(device.ms)),
      h("td", { class: "fav" }, favorite),
    );
  }

  private badges(ports: number[]): HTMLElement[] {
    const labels: string[] = [];
    for (const [port, badge] of BADGES) {
      if (ports.includes(port) && !labels.includes(text(badge))) labels.push(text(badge));
    }
    const rest = ports.filter((p) => !BADGES.some(([port]) => port === p) && p !== 135 && p !== 139).length;
    const tags = labels.slice(0, 4).map((l) => h("span", { class: "badge" }, l));
    const more = labels.length - 4 + rest;
    if (more > 0) tags.push(h("span", { class: "badge more" }, `+${more}`));
    return tags;
  }

  /** Ports by number, when the list is about ports. */
  private numberBadges(ports: number[]): HTMLElement[] {
    const max = 6;
    const first = [...ports].sort((a, b) => Number(this.portFilter.has(b)) - Number(this.portFilter.has(a)) || a - b);
    const tags = first.slice(0, max).map((port) =>
      h("span", { class: `badge${this.portFilter.has(port) ? " hit" : ""}` }, h("b", { class: "mono" }, String(port)), ` ${this.portName(port)}`),
    );
    if (first.length > max) tags.push(h("span", { class: "badge more" }, `+${first.length - max}`));
    return tags;
  }

  private goneRow(known: Known): HTMLTableRowElement {
    const row = h(
      "tr",
      { class: "gone", tabindex: -1 },
      h("td", { class: "sel" }),
      h("td", { class: "col-kind" }, h("span", { class: "net-dot off" }), h("i", { class: "glyph" }, KIND_GLYPH[known.kind] ?? KIND_GLYPH.unknown)),
      h(
        "td",
        { class: "col-name" },
        h("div", { class: "name-line" }, h("strong", {}, known.name || t("netNoName")), h("b", { class: "tag gone" }, t("netGoneTag"))),
        h("div", { class: "sub" }, t("netLastSeen", { when: dateTime(known.lastSeen) }) + (known.comment ? ` · ${known.comment}` : "")),
      ),
      h("td", { class: "col-ip mono" }, known.ip),
      h("td", { class: "col-vendor" }, known.vendor ?? "—"),
      h("td", { class: "col-mac mono" }, known.mac ?? "—"),
      h("td", { class: "col-ports" }),
      h("td", { class: "col-ms" }, "—"),
      h("td", { class: "fav" }),
    );
    row.title = t("netGoneHelp");
    return row;
  }

  private renderEmpty(shown: number) {
    const hasRows = shown > 0;
    this.empty.hidden = hasRows;
    if (hasRows) return;
    const filtered = this.query !== "" || this.portFilter.size > 0;
    if (this.scan.running || this.hunt?.phase === "ports") {
      this.empty.replaceChildren(h("div", { class: "radar" }), h("p", {}, t(this.hunt ? "huntSearching" : "netSearching")));
    } else if (this.hunt && !filtered && this.devices.size > 0) {
      this.empty.replaceChildren(
        h("p", {}, t(this.hunt.stopped ? "huntNobodyStopped" : "huntNobody", { n: this.devices.size })),
        h("button", { type: "button", class: "outlined", click: () => { this.huntAll = true; this.renderTable(true); } }, t("huntShowAll")),
      );
    } else if (filtered && this.devices.size > 0) {
      this.empty.replaceChildren(h("p", {}, t("netNoMatch")));
    } else if (this.scan.ended) {
      this.empty.replaceChildren(h("p", {}, t("netNothing")));
    } else {
      this.empty.replaceChildren(
        h("i", { class: "glyph big" }, "\uE701"),
        h("p", { class: "lead" }, t("netEmptyLead")),
        h("p", {}, t("netEmptyText")),
      );
    }
  }

  // Details of one device

  private select(ip: string | null) {
    const before = this.selected;
    this.selected = ip;
    for (const changed of [before, ip]) {
      if (changed) this.rows.get(changed)?.classList.toggle("selected", changed === ip);
    }
    this.renderDetail();
    if (ip) {
      const device = this.devices.get(ip);
      if (device && this.openPorts(device).includes(445) && !this.shares.has(ip)) void this.loadShares(ip);
      this.detail.focus();
    } else if (before) {
      this.rows.get(before)?.focus();
    }
  }

  private renderDetail() {
    const device = this.selected ? this.devices.get(this.selected) : undefined;
    this.root.classList.toggle("with-detail", !!device);
    this.detail.hidden = !device;
    if (!device) {
      this.detail.replaceChildren();
      return;
    }
    // Keep what is being typed in the note.
    const note = this.detail.querySelector<HTMLTextAreaElement>("textarea.net-note");
    const typing = note && document.activeElement === note ? note : null;
    const guess = this.guess(device);
    const known = this.known(device);
    const name = nameOf(device) || known?.name || device.ip;
    const close = h("button", { class: "icon", type: "button", click: () => this.select(null) }, glyph.close);
    label(close, "close");
    const clue = this.clueText(guess);
    this.detail.replaceChildren(
      h(
        "header",
        { class: "net-detail-head" },
        h("i", { class: `glyph kind-big kind-${guess.kind}` }, KIND_GLYPH[guess.kind]),
        h(
          "div",
          {},
          h("h3", {}, name),
          ownerNameOf(device) ? h("p", { class: "owner" }, h("i", { class: "glyph" }, "\uE77B"), h("span", {}, ownerNameOf(device))) : "",
          h("p", {}, `${kindName(guess.kind)}${clue ? ` · ${clue}` : ""}`),
        ),
        close,
      ),
      this.actions(device),
      this.facts(device, known),
      typing ?? this.note(device),
      this.portsSection(device),
      this.sharesSection(device),
      this.nmapSection(device),
    );
  }

  private clueText(guess: Guess): string {
    switch (guess.clue) {
      case "port":
        return t("clue_port", { port: guess.detail ?? "" });
      case "vendor":
        return t("clue_vendor", { vendor: guess.detail ?? "" });
      case "upnp":
        return t("clue_upnp");
      case "name":
        return t("clue_name");
      case "privateMac":
        return t("clue_privateMac");
      case "netbios":
        return t("clue_netbios");
      case "ttl":
        return t("clue_ttl", { ttl: guess.detail ?? "" });
      case "announce":
        return t("clue_announce", { service: guess.detail ?? "" });
      case "model":
        return t("clue_model", { model: guess.detail ?? "" });
      default:
        return "";
    }
  }

  private webTarget(device: Device): { port: number; secure: boolean } | null {
    if (device.web) return { port: device.web.port, secure: device.web.secure };
    const open = this.openPorts(device);
    const found = WEB_PORTS.find(([port]) => open.includes(port));
    return found ? { port: found[0], secure: found[1] } : null;
  }

  private actions(device: Device): HTMLElement {
    const button = (icon: string, key: Key, run: () => void, extra = "", explain?: Key) => {
      const made = h("button", { type: "button", class: `outlined ${extra}`, click: run }, h("i", { class: "glyph" }, icon), h("span", {}, t(key)));
      return explain ? tip(made, t(explain)) : made;
    };
    const items: HTMLElement[] = [button(glyph.ping, "ping", () => this.host.ping(device.ip), "primary-soft", "tip_ping")];
    if (this.isSaved(device.ip)) {
      const done = button(glyph.saved, "scanSaved", () => {});
      done.setAttribute("disabled", "");
      items.push(done);
    } else {
      items.push(button(glyph.save, "save", () => this.saveOne(device), "", "tip_save"));
    }
    const web = this.webTarget(device);
    if (web) items.push(button(glyph.web, "netOpenSite", () => this.openWith(web.secure ? "https" : "http", device.ip, web.port), "", "tip_site"));
    const open = this.openPorts(device);
    if (open.includes(3389)) items.push(button(glyph.rdp, "netOpenRdp", () => this.openWith("rdp", device.ip, 3389), "", "tip_rdp"));
    if (open.includes(445) || open.includes(139)) items.push(button(glyph.share, "netOpenShares", () => this.openWith("share", device.ip), "", "tip_shares"));
    if (device.mac && !device.thisPc) items.push(button(glyph.wake, "netWake", () => void this.wake(device), "", "tip_wake"));
    const copy = button(glyph.copy, "netCopy", () => {
      const entries = [
        { icon: glyph.copy, text: t("netCopyIp", { value: device.ip }), run: () => void navigator.clipboard.writeText(device.ip) },
      ];
      if (device.mac) entries.push({ icon: glyph.copy, text: t("netCopyMac", { value: device.mac }), run: () => void navigator.clipboard.writeText(device.mac!) });
      const name = nameOf(device);
      if (name) entries.push({ icon: glyph.copy, text: t("netCopyName", { value: name }), run: () => void navigator.clipboard.writeText(name) });
      popMenu(copy, entries);
    }, "", "tip_copy");
    items.push(copy);
    return h("div", { class: "net-actions" }, ...items);
  }

  private facts(device: Device, known: Known | undefined): HTMLElement {
    const rows: HTMLElement[] = [];
    const fact = (key: Key, value: string | null | undefined, className = "") => {
      if (value) rows.push(h("dt", {}, t(key)), h("dd", { class: className }, value));
    };
    fact("colIp", device.ip, "mono");
    fact("colMac", device.mac ? `${device.mac}${device.privateMac ? ` · ${t("netPrivateMacShort")}` : ""}` : null, "mono");
    fact("netFriendly", device.friendly);
    fact("colVendor", device.vendor);
    const upnp = device.upnp;
    fact("netModel", [upnp?.maker, upnp?.model].filter(Boolean).join(" ") || device.model || null);
    fact("netAnnounces", device.announces?.length ? device.announces.join(", ") : null);
    fact("netUpnpName", upnp?.name);
    fact("netNetbios", device.netbios);
    fact("netWorkgroup", device.workgroup);
    fact("netMdns", device.mdns ? `${device.mdns}.local` : null);
    fact("netDns", device.dns);
    if (device.web) {
      const site = [device.web.title, device.web.server, `HTTP ${device.web.status}`].filter(Boolean).join(" · ");
      fact("netSite", site);
    }
    fact("netUpnpServer", upnp?.server);
    const system = systemOf(device.ttl);
    fact("netSystem", system ? `${t(system)} (TTL ${device.ttl})` : null);
    fact("colMs", device.ms === null ? t("netNoPing") : replyTime(device.ms));
    if (known) {
      fact("netFirstSeen", dateTime(known.firstSeen));
    }
    return h("dl", { class: "net-facts" }, ...rows);
  }

  private note(device: Device): HTMLElement {
    const known = this.known(device);
    const note = h("textarea", { class: "net-note", rows: 2, maxlength: 500, placeholder: t("netNotePlaceholder") });
    note.value = known?.comment ?? "";
    label(note, "netNote");
    note.addEventListener("input", () => {
      const entry = this.remember(device);
      entry.comment = note.value;
      this.dirty.add(device.ip);
      this.schedule();
      this.persistSoon();
    });
    return note;
  }

  /** The device's entry in network.json, made on first use. */
  private remember(device: Device): Known {
    const key = keyOf(device);
    const now = Date.now();
    this.inventory.known[key] ??= {
      key,
      ip: device.ip,
      mac: device.mac,
      name: nameOf(device),
      vendor: device.vendor,
      kind: this.guess(device).kind,
      comment: "",
      favorite: false,
      firstSeen: now,
      lastSeen: now,
    };
    return this.inventory.known[key];
  }

  private toggleFavorite(device: Device) {
    const entry = this.remember(device);
    entry.favorite = !entry.favorite;
    this.dirty.add(device.ip);
    this.schedule();
    this.persist();
  }

  // Ports

  private portsSection(device: Device): HTMLElement {
    const report = this.reports.get(device.ip);
    const running = this.ports.running && this.ports.hosts.includes(device.ip);
    const profile = h(
      "select",
      { class: "net-profile" },
      ...PROFILES.map((p) => {
        const count = p === "custom" ? null : portCount(p);
        const name = t(`profile_${p}`);
        return h("option", { value: p, selected: p === this.profile }, count ? `${name} (${count.toLocaleString()})` : name);
      }),
    );
    label(profile, "netProfile");
    const custom = h("input", { class: "net-custom mono", value: this.customPorts, placeholder: "80, 443, 8000-8100", hidden: this.profile !== "custom" });
    label(custom, "netCustomPorts");
    const problem = h("p", { class: "error", role: "alert" });
    profile.addEventListener("change", () => {
      this.profile = profile.value as Profile;
      custom.hidden = this.profile !== "custom";
      if (!custom.hidden) custom.focus();
    });
    custom.addEventListener("input", () => {
      this.customPorts = custom.value;
      problem.textContent = "";
    });
    const start = h(
      "button",
      { type: "submit", class: running ? "outlined" : "primary" },
      h("i", { class: "glyph" }, running ? glyph.stop : glyph.ports),
      h("span", {}, t(running ? "scanStop" : "netCheckPorts")),
    );
    const form = h(
      "form",
      {
        class: "net-port-form",
        submit: (event: Event) => {
          event.preventDefault();
          if (running) return void invoke("net_ports_stop");
          const spec = this.profile === "custom" ? custom.value.trim() : this.profile;
          if (portCount(spec) === null) {
            problem.textContent = t("netPortsInvalid");
            custom.focus();
            return;
          }
          void this.checkPorts([device.ip], spec);
        },
      },
      profile,
      custom,
      start,
    );

    const parts: (HTMLElement | string)[] = [h("h4", {}, t("netPorts"), help(t("tip_ports"), t("netPorts"))), form, problem];
    if (running) {
      const percent = this.ports.total ? Math.round((this.ports.done / this.ports.total) * 100) : 0;
      parts.push(
        h("div", { class: "net-progress small" }, h("span", { style: `width:${percent}%` })),
        h("p", { class: "hint ports-progress" }, t("netPortsProgress", { percent })),
      );
    }
    if (report) parts.push(...this.portReport(device, report));
    else if (!running) parts.push(h("p", { class: "hint" }, t("netPortsIntro")));
    return h("section", { class: "net-section net-ports" }, ...parts);
  }

  private portReport(device: Device, report: PortReport): HTMLElement[] {
    const closed = countPorts(report.closed);
    const filtered = countPorts(report.filtered);
    const legend = (state: "open" | "closed" | "filtered", count: number | null) => {
      const item = h(
        "div",
        { class: `port-state ${state}` },
        h("span", { class: "port-dot" }),
        h("strong", {}, count === null ? "…" : count.toLocaleString()),
        h("span", {}, t(`port_${state}`)),
      );
      tip(item, t(`port_${state}_help`));
      return item;
    };
    const out: HTMLElement[] = [
      h(
        "div",
        { class: "port-legend" },
        legend("open", report.open.length),
        legend("closed", report.done ? closed : null),
        legend("filtered", report.done ? filtered : null),
      ),
      h("p", { class: "hint" }, t("portLegendHelp")),
    ];
    if (report.open.length > 0) {
      const rows = report.open.map((port) => {
        const detail = report.details[port];
        const service = detail?.service ?? report.services[port] ?? null;
        const what = [detail?.title, detail?.server, detail?.banner].filter(Boolean).join(" · ");
        const action = this.portAction(device, port, service);
        return h(
          "tr",
          {},
          h("td", { class: "mono" }, String(port)),
          h("td", {}, h("strong", {}, serviceLabel(service)), service ? h("span", { class: "sub mono" }, service) : ""),
          h("td", { class: "what", title: what }, h("div", {}, what || (report.done ? "" : "…"))),
          h("td", {}, action ?? ""),
        );
      });
      out.push(
        h(
          "table",
          { class: "port-table" },
          h("thead", {}, h("tr", {}, h("th", {}, t("colPort")), h("th", {}, t("colService")), h("th", {}, t("colAnswer")), h("th"))),
          h("tbody", {}, ...rows),
        ),
      );
    } else if (report.done) {
      out.push(h("p", { class: "hint" }, t("netNoOpen")));
    }
    const list = (key: Key, ranges: Range[], count: number) =>
      count > 0
        ? h("details", { class: "port-ranges" }, h("summary", {}, t(key, { n: count.toLocaleString() })), h("p", { class: "mono" }, rangesText(ranges, 40)))
        : "";
    if (report.done) {
      const closedList = list("netClosedList", report.closed, closed);
      const filteredList = list("netFilteredList", report.filtered, filtered);
      if (closedList) out.push(closedList);
      if (filteredList) out.push(filteredList);
    }
    return out;
  }

  private portAction(device: Device, port: number, service: string | null): HTMLElement | null {
    const make = (key: Key, run: () => void) => h("button", { type: "button", class: "link", click: run }, t(key));
    if (service === "http" || service === "http-proxy" || service === "upnp-http") return make("netOpen", () => this.openWith("http", device.ip, port));
    if (service === "https" || service === "https-alt") return make("netOpen", () => this.openWith("https", device.ip, port));
    if (service === "ms-wbt-server") return make("netOpen", () => this.openWith("rdp", device.ip, port));
    if (service === "microsoft-ds") return make("netOpen", () => this.openWith("share", device.ip));
    return null;
  }

  private async checkPorts(hosts: string[], spec: string, hunting = false) {
    if (this.ports.running) {
      // Its end will not be heard once another check starts.
      void invoke("net_ports_stop");
      this.onPortsEnd(true);
    }
    if (hunting) this.hunt!.phase = "ports";
    for (const ip of hosts) {
      this.reports.set(ip, { spec, open: [], closed: [], filtered: [], services: {}, details: {}, done: false, at: Date.now() });
      this.dirty.add(ip);
    }
    Object.assign(this.ports, { running: true, hosts, done: 0, total: hosts.length * (portCount(spec) ?? 0) });
    this.schedule();
    this.renderDetail();
    this.renderPortsProgress();
    try {
      await this.begin(this.ports, () => invoke<number>("net_ports", { hosts, spec }));
    } catch (failure) {
      this.ports.running = false;
      if (hunting && this.hunt) Object.assign(this.hunt, { phase: "done", stopped: true, ended: Date.now() });
      for (const ip of hosts) this.reports.delete(ip);
      this.host.notify(String(failure) === "portsInvalid" ? t("netPortsInvalid") : String(failure), "bad");
      this.renderAll();
    }
  }

  private portsForAll(anchor: HTMLElement) {
    const hosts = this.visible().map((d) => d.ip);
    if (this.ports.running) {
      void invoke("net_ports_stop");
      return;
    }
    if (hosts.length === 0) {
      this.host.notify(t("netPortsNobody"), "warn");
      return;
    }
    popMenu(
      anchor,
      (["quick", "common"] as const).map((spec) => ({
        icon: glyph.ports,
        text: t("netPortsAllRun", { profile: t(`profile_${spec}`), n: hosts.length }),
        run: () => void this.checkPorts(hosts, spec),
      })),
    );
  }

  private onPortOpen(ip: string, port: number, service: string | null) {
    const report = this.reports.get(ip);
    if (!report) return;
    if (!report.open.includes(port)) report.open = [...report.open, port].sort((a, b) => a - b);
    report.services[port] = service;
    this.seenOpen.set(ip, (this.seenOpen.get(ip) ?? new Set()).add(port));
    this.dirty.add(ip);
    this.schedule();
    if (this.selected === ip) this.renderDetail();
  }

  private onPortHost(ip: string, open: number[], closed: Range[], filtered: Range[]) {
    const report = this.reports.get(ip);
    if (!report) return;
    Object.assign(report, { open, closed, filtered, done: true });
    for (const port of this.seenOpen.get(ip) ?? []) {
      if (closed.some(([first, last]) => port >= first && port <= last)) this.seenOpen.get(ip)!.delete(port);
    }
    this.dirty.add(ip);
    this.schedule();
    if (this.selected === ip) {
      if (open.includes(445) && !this.shares.has(ip)) void this.loadShares(ip);
      this.renderDetail();
    }
  }

  private onPortDetail(ip: string, port: number, detail: PortDetail) {
    const report = this.reports.get(ip);
    if (!report) return;
    report.details[port] = detail;
    if (this.selected === ip) this.renderDetail();
  }

  private onPortsEnd(stopped: boolean) {
    this.ports.running = false;
    if (this.hunt?.phase === "ports") Object.assign(this.hunt, { phase: "done", stopped, ended: Date.now() });
    for (const ip of this.ports.hosts) {
      const report = this.reports.get(ip);
      // A stopped check keeps what it found.
      if (report && !report.done) report.done = report.open.length > 0;
      if (report && !report.done) this.reports.delete(ip);
      this.dirty.add(ip);
    }
    this.schedule();
    this.renderDetail();
    this.renderPortsProgress();
  }

  private renderPortsProgress() {
    this.renderStatus();
    if (this.selected && this.ports.hosts.includes(this.selected)) {
      const bar = this.detail.querySelector<HTMLElement>(".net-ports .net-progress span");
      const note = this.detail.querySelector<HTMLElement>(".ports-progress");
      const percent = this.ports.total ? Math.round((this.ports.done / this.ports.total) * 100) : 0;
      if (bar) bar.style.width = `${percent}%`;
      if (note) note.textContent = t("netPortsProgress", { percent });
    }
  }

  // Shared folders

  private sharesSection(device: Device): HTMLElement | string {
    const open = this.openPorts(device);
    const state = this.shares.get(device.ip);
    if (!state && !open.includes(445) && !open.includes(139)) return "";
    const parts: (HTMLElement | string)[] = [h("h4", {}, t("netShares"))];
    if (!state) {
      parts.push(h("button", { type: "button", class: "outlined", click: () => void this.loadShares(device.ip) }, t("netSharesLoad")));
    } else if ("loading" in state) {
      parts.push(h("p", { class: "hint" }, h("span", { class: "spinner" }), " ", t("netSharesLoading")));
    } else if ("error" in state) {
      parts.push(
        h("p", { class: "hint" }, t(state.error === "5" ? "netSharesDenied" : "netSharesFailed", { code: state.error })),
        h("button", { type: "button", class: "outlined", click: () => this.openWith("share", device.ip) }, h("i", { class: "glyph" }, glyph.share), h("span", {}, t("netOpenShares"))),
      );
    } else if (state.list.length === 0) {
      parts.push(h("p", { class: "hint" }, t("netSharesNone")));
    } else {
      parts.push(
        h(
          "ul",
          { class: "share-list" },
          ...state.list.map((share) =>
            h(
              "li",
              {},
              h("i", { class: "glyph" }, share.kind === "printer" ? glyph.printer : glyph.share),
              h("div", {}, h("strong", {}, share.name), share.remark ? h("span", { class: "sub" }, share.remark) : ""),
              share.kind === "disk" ? h("button", { type: "button", class: "link", click: () => this.openWith("share", device.ip, undefined, share.name) }, t("netOpen")) : "",
            ),
          ),
        ),
      );
    }
    return h("section", { class: "net-section" }, ...parts);
  }

  private async loadShares(ip: string) {
    this.shares.set(ip, { loading: true });
    if (this.selected === ip) this.renderDetail();
    try {
      this.shares.set(ip, { list: await invoke<Share[]>("net_shares", { ip }) });
    } catch (failure) {
      this.shares.set(ip, { error: String(failure) });
    }
    if (this.selected === ip) this.renderDetail();
  }

  // Nmap

  private nmapSection(device: Device): HTMLElement {
    const parts: (HTMLElement | string)[] = [h("h4", {}, t("netNmap"))];
    if (!this.nmapExe) {
      parts.push(h("p", { class: "hint" }, t("netNmapMissing")));
      return h("section", { class: "net-section nmap" }, ...parts);
    }
    const state = this.nmap.get(device.ip);
    const running = !!state && "running" in state;
    parts.push(
      h("p", { class: "hint" }, t("netNmapHelp")),
      h(
        "button",
        {
          type: "button",
          class: running ? "outlined" : "outlined",
          click: () => (running ? this.stopNmap(device.ip) : void this.runNmap(device.ip)),
        },
        running ? h("span", { class: "spinner" }) : h("i", { class: "glyph" }, glyph.search),
        h("span", {}, t(running ? "netNmapStop" : "netNmapRun")),
      ),
    );
    if (state && "error" in state) parts.push(h("p", { class: "error" }, t("netNmapFailed", { error: state.error })));
    if (state && "result" in state) {
      const { result } = state;
      if (result.os) parts.push(h("p", {}, h("strong", {}, t("netNmapOs")), " ", result.os));
      if (result.ports.length > 0) {
        parts.push(
          h(
            "table",
            { class: "port-table" },
            h("thead", {}, h("tr", {}, h("th", {}, t("colPort")), h("th", {}, t("colState")), h("th", {}, t("colService")), h("th", {}, t("colVersion")))),
            h(
              "tbody",
              {},
              ...result.ports.map((p) =>
                h(
                  "tr",
                  {},
                  h("td", { class: "mono" }, String(p.port)),
                  h("td", {}, h("span", { class: `port-dot ${p.state.startsWith("open") ? "open" : p.state.startsWith("closed") ? "closed" : "filtered"}` }), " ", p.state),
                  h("td", {}, p.service),
                  h("td", { class: "what", title: p.version }, h("div", {}, p.version)),
                ),
              ),
            ),
          ),
        );
      }
      if (result.ignored) parts.push(h("p", { class: "hint" }, t("netNmapIgnored", { text: result.ignored })));
    }
    return h("section", { class: "net-section nmap" }, ...parts);
  }

  private async runNmap(ip: string) {
    this.nmap.set(ip, { running: true });
    this.nmapRun.ip = ip;
    this.renderDetail();
    try {
      await this.begin(this.nmapRun, () => invoke<number>("nmap_start", { ip }));
    } catch (failure) {
      this.nmap.set(ip, { error: String(failure) });
      this.renderDetail();
    }
  }

  private stopNmap(ip: string) {
    void invoke("nmap_stop");
    this.nmap.delete(ip);
    this.renderDetail();
  }

  // Actions

  private openWith(kind: "http" | "https" | "rdp" | "share", ip: string, port?: number, share?: string) {
    invoke("net_open", { kind, ip, port: port ?? null, share: share ?? null }).catch((error) =>
      this.host.notify(t("netOpenFailed", { error: String(error) }), "bad"),
    );
  }

  private async wake(device: Device) {
    try {
      await invoke("net_wake", { mac: device.mac });
      this.host.notify(t("netWakeSent", { name: nameOf(device) || device.ip }), "good");
    } catch (error) {
      this.host.notify(t("netWakeFailed", { error: String(error) }), "bad");
    }
  }

  private target(device: Device, group: string): Target {
    const name = this.known(device)?.name || nameOf(device) || device.ip;
    return { id: crypto.randomUUID(), name, address: device.ip, group };
  }

  private saveOne(device: Device) {
    this.host.save([this.target(device, t("scanGroup"))], false);
    this.refreshSaved();
  }

  private saveMarked(ips: string[]) {
    const group = h("input", { value: t("scanGroup"), maxlength: 40, autocomplete: "off" });
    const openToo = h("input", { type: "checkbox" });
    const dialog = modal(
      t("scanSaveN", { n: ips.length }),
      h(
        "form",
        {
          submit: (event: Event) => {
            event.preventDefault();
            const devices = ips.flatMap((ip) => (this.devices.has(ip) ? [this.devices.get(ip)!] : []));
            dialog.close();
            this.host.save(devices.map((d) => this.target(d, group.value.trim())), openToo.checked);
            this.checked.clear();
            this.refreshSaved();
            this.renderChips();
          },
        },
        h("label", { class: "field" }, h("span", {}, t("group")), group),
        h("label", { class: "check" }, openToo, h("span", {}, t("scanOpen"))),
        h(
          "div",
          { class: "actions" },
          h("button", { class: "quiet", type: "button", click: () => dialog.close() }, t("cancel")),
          h("button", { class: "primary" }, t("save")),
        ),
      ),
    );
    group.focus();
    group.select();
  }

  private async export(html: boolean) {
    const devices = this.visible();
    if (devices.length === 0) {
      this.host.notify(t("netExportEmpty"), "warn");
      return;
    }
    const header = [t("colState"), t("colName"), t("colIp"), t("colMac"), t("colVendor"), t("colKind"), t("netOpenPorts"), t("colMs"), t("netNote"), t("netFirstSeen")];
    const rows = devices
      .sort((a, b) => compareBy("ip", nameOf, () => "", () => 0)(a, b, false))
      .map((d) => {
        const known = this.known(d);
        return [
          this.fresh.has(keyOf(d)) ? t("netNew") : t("netOnline"),
          known?.name || nameOf(d),
          d.ip,
          d.mac ?? "",
          d.vendor ?? (d.privateMac ? t("netPrivateMac") : ""),
          kindName(this.guess(d).kind),
          this.openPorts(d).join(", "),
          d.ms === null ? "" : replyTime(d.ms),
          known?.comment ?? "",
          known ? dateTime(known.firstSeen) : "",
        ];
      });
    for (const known of this.showGone ? this.gone : []) {
      rows.push([t("netGoneTag"), known.name, known.ip, known.mac ?? "", known.vendor ?? "", kindName(known.kind), "", "", known.comment, dateTime(known.firstSeen)]);
    }
    const stamp = new Date().toISOString().slice(0, 10);
    const title = t("netReportTitle", { range: this.scan.range || this.range.value });
    const subtitle = t("netReportSubtitle", { when: dateTime(this.scan.ended || Date.now()), n: devices.length });
    const content = html ? toHtml(title, subtitle, header, rows) : toCsv(header, rows);
    try {
      const saved = await invoke<boolean>("save_report", { fileName: `pinggrid-rede-${stamp}.${html ? "html" : "csv"}`, content, html });
      if (saved) this.host.notify(t("netExported"), "good");
    } catch (error) {
      this.host.notify(t("netExportFailed", { error: String(error) }), "bad");
    }
  }

  private persist() {
    clearTimeout(this.saveTimer);
    this.saveTimer = 0;
    invoke("net_save", { data: this.inventory }).catch((error) => this.host.notify(t("storageError", { error: String(error) }), "bad"));
  }

  private persistSoon() {
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.persist(), 800);
  }
}

function matchesKnown(known: Known, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = [known.name, known.ip, known.mac, known.vendor, known.comment].filter(Boolean).join(" ").toLowerCase();
  return words.every((word) => text.includes(word));
}
