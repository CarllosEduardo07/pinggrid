// These mirror the Rust structs in src-tauri/src.

export type Kind = "ok" | "timeout" | "net" | "host" | "ttl" | "dns" | "refused" | "http" | "tls" | "error";

export interface Line {
  ts: number;
  kind: Kind;
  from: string | null;
  ms: number;
  ttl: number | null;
  /** The HTTP status, for web addresses. */
  status?: number;
}

export interface Incident {
  id: string;
  address: string;
  name: string;
  startedAt: number;
  endedAt: number | null;
  lost: number;
  kind: Kind;
  state: "active" | "recovered" | "stopped" | "interrupted";
  excerpt: Line[];
}

/** What one run did on one date. Runs go from opening a pane to closing it. */
export interface PingRecord {
  id: string;
  run: string;
  address: string;
  name: string;
  day: string;
  startedAt: number;
  endedAt: number;
  activeMs: number;
  downMs: number;
  sent: number;
  lost: number;
  failures: number;
  rttSum: number;
  rttMin: number | null;
  rttMax: number | null;
}

export interface Target {
  id: string;
  name: string;
  address: string;
  /** Empty when the address is in no group. */
  group: string;
}

export interface Settings {
  language: string;
  color: string;
  textSize: string;
  intervalMs: number;
  timeoutMs: number;
  alertAfter: number;
  sound: boolean;
  notify: boolean;
  reopen: boolean;
  sideHidden: boolean;
  closedGroups: string[];
  /** Average reply time that counts as slow. 0 is off. */
  slowMs: number;
  startWithWindows: boolean;
  closeToTray: boolean;
  trayHintShown: boolean;
  /** Share of the latest pings lost, in percent, that raises an alert. 0 is off. */
  lossPercent: number;
  /** Addresses whose alerts are off until a time. 0 means until turned back on. */
  muted: Record<string, number>;
  /** Shortcuts that work in any program, such as "Ctrl+Alt+P". Empty is off. */
  globalShow: string;
  globalMini: string;
  /** Whether each ping line also goes to a text file. */
  savePings: boolean;
  /** Where those files go. Empty is Documents\PingGrid\Pings. */
  pingsFolder: string;
  /** Keeps the computer from sleeping while there are pings. */
  keepAwake: boolean;
}

export interface Config {
  targets: Target[];
  open: string[];
  settings: Settings;
}
