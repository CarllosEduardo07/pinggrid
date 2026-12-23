import type { Key } from "./i18n.ts";

/** What a key press inside the window does. main.ts acts on these ids. */
export type Action =
  | "side"
  | "quick"
  | "add"
  | "pauseAll"
  | "summary"
  | "timeline"
  | "mini"
  | "scan"
  | "settings"
  | "pane";

export interface Shortcut {
  keys: string;
  /** For mouse gestures: the words shown instead of keys. */
  gesture?: Key;
  what: Key;
  action?: Action;
}

/** Every shortcut inside the window, in the order the settings list them. */
export const shortcuts: Shortcut[] = [
  { keys: "Ctrl+L", what: "keyQuick", action: "quick" },
  { keys: "Ctrl+N", what: "keyAdd", action: "add" },
  { keys: "Ctrl+B", what: "keySide", action: "side" },
  { keys: "Ctrl+P", what: "keyPauseAll", action: "pauseAll" },
  { keys: "Ctrl+H", what: "keySummary", action: "summary" },
  { keys: "Ctrl+T", what: "keyTimeline", action: "timeline" },
  { keys: "Ctrl+F", what: "keyScan", action: "scan" },
  { keys: "Ctrl+M", what: "keyMini", action: "mini" },
  { keys: "Ctrl+,", what: "keySettings", action: "settings" },
  { keys: "Ctrl+1 … 9", what: "keyPane", action: "pane" },
  { keys: "Esc", what: "keyEscape" },
  { keys: "Enter", what: "keyEnter" },
  { keys: "", gesture: "gestureDouble", what: "keyDouble" },
  { keys: "", gesture: "gestureDrag", what: "keyDrag" },
];

/**
 * The global shortcut choices. A global shortcut takes its keys from every
 * other program, so Ctrl+Shift ones (used by editors and browsers) are left
 * out. The app tests that it can read each one.
 */
export const globalShowChoices = ["Ctrl+Alt+P", "Ctrl+Alt+K", "Alt+Shift+P"];
export const globalMiniChoices = ["Ctrl+Alt+N", "Ctrl+Alt+M", "Alt+Shift+M"];

/** The shortcut a key press matches, if any. Digits pick a pane. */
export function actionFor(event: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean; key: string }): Action | null {
  if (!event.ctrlKey || event.altKey || event.shiftKey) return null;
  const key = event.key.toLowerCase();
  if (/^[1-9]$/.test(key)) return "pane";
  const found = shortcuts.find((s) => s.action && s.keys.toLowerCase() === `ctrl+${key}`);
  return found?.action ?? null;
}
