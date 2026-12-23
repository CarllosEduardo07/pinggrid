import { invoke } from "@tauri-apps/api/core";
import { locale, t, template } from "./i18n.ts";
import { dayOf } from "./records.ts";

/** Where things are kept on this computer. Paths come from the Rust side. */
export interface LogPlace {
  on: boolean;
  folder: string;
  defaultFolder: string;
  dataFolder: string;
}

export const loadPlace = () => invoke<LogPlace>("log_place");

/** The folder name of an address. src-tauri/src/pinglog.rs has the same rule. */
export function folderName(address: string): string {
  const name = address
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]/g, "_")
    .trim()
    .replace(/\.+$/, "");
  return [...name].slice(0, 120).join("") || "_";
}

/** Today's file of an address. */
export const fileOf = (folder: string, address: string, now = Date.now()) =>
  `${folder.replace(/\\+$/, "")}\\${folderName(address)}\\${dayOf(now)}.txt`;

/** The words of the text files. They keep {placeholders} for Rust to fill. */
export function logTexts(): Record<string, string> {
  const time = `${t("lineTime")}{time}`;
  const rest = (text: string) => text.replace("{rest}", time);
  const kinds = ["timeout", "net", "host", "ttl", "dns", "refused", "http", "tls", "error"] as const;
  return {
    logOk: template("lineReply").replace("{rest}", `${t("lineBytes")} ${time} {ttl}`),
    logPort: rest(template("linePort")),
    logWeb: rest(template("lineWeb")),
    logWebError: template("lineWebError"),
    logFailFrom: template("lineReply").replace("{rest}", "{reason}"),
    logHeader: template("logHeader"),
    logStarted: template("logStarted"),
    logDayFirst: locale() === "pt-BR" ? "1" : "",
    ...Object.fromEntries(kinds.map((kind) => [`kind_${kind}`, t(`kind_${kind}`)])),
  };
}
