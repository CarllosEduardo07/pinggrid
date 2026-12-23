import { parseAddress } from "./address.ts";
import type { Config, Settings, Target } from "./types.ts";

export const partNames = ["targets", "open", "settings", "records", "incidents"] as const;
export type Part = (typeof partNames)[number];

/** How many items a file or this app holds of each part. Null when absent. */
export type Contents = Record<Part, number | null>;
export type Parts = Record<Part, boolean>;

export interface Imported {
  targets: Target[] | null;
  open: string[] | null;
  settings: Settings | null;
}

/**
 * Adds imported saved addresses and settings. Addresses already saved here keep
 * their names. Returns the new configuration and the addresses to open.
 */
export function mergeImport(config: Config, data: Imported): { config: Config; open: string[] } {
  const targets = [...config.targets];
  for (const { name, address, group } of data.targets ?? []) {
    const host = parseAddress(address);
    if (host && !targets.some((t) => t.address === host)) {
      targets.push({ id: crypto.randomUUID(), name: name.trim() || host, address: host, group: (group ?? "").trim() });
    }
  }
  const open = (data.open ?? []).map(parseAddress).filter((host) => host !== null);
  // Window state belongs to this PC, not to the file.
  const settings = data.settings
    ? { ...data.settings, sideHidden: config.settings.sideHidden, trayHintShown: config.settings.trayHintShown }
    : config.settings;
  return { config: { ...config, targets, settings }, open: [...new Set(open)] };
}
