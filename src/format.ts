import { hostOf, isWeb, splitPort } from "./address.ts";
import { locale, t, type Key } from "./i18n.ts";
import type { Incident, Kind, Line } from "./types.ts";

const two = (n: number) => String(n).padStart(2, "0");

export function clock(ts: number): string {
  const d = new Date(ts);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/** Full date with the year. Portuguese uses day/month/year. */
export function date(ts: number): string {
  const options: Intl.DateTimeFormatOptions =
    locale() === "pt-BR" ? { day: "2-digit", month: "2-digit", year: "numeric" } : { dateStyle: "medium" };
  return new Intl.DateTimeFormat(locale(), options).format(ts);
}

export const dateTime = (ts: number) => `${date(ts)} ${clock(ts)}`;

export function percent(part: number, total: number): string {
  const value = total === 0 ? 0 : (part / total) * 100;
  if (value > 0 && value < 1) return "<1%";
  // Never round a loss up to "everything".
  return `${value < 100 ? Math.min(99, Math.round(value)) : 100}%`;
}

export function duration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const [h, m, s] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
  if (h > 0) return `${h} h ${two(m)} min`;
  return m > 0 ? `${m} min ${two(s)} s` : `${s} s`;
}

const startOfDay = (ts: number) => new Date(ts).setHours(0, 0, 0, 0);

export function dayName(ts: number, now = Date.now()): string {
  // Rounding absorbs the 23 and 25 hour days of daylight saving changes.
  const days = Math.round((startOfDay(now) - startOfDay(ts)) / 86_400_000);
  if (days === 0) return `${t("today")}, ${date(ts)}`;
  if (days === 1) return `${t("yesterday")}, ${date(ts)}`;
  return date(ts);
}

export const reason = (kind: Kind) => (kind === "ok" ? "" : t(`kind_${kind}`));

export const replyTime = (ms: number) => (ms < 1 ? "<1ms" : `${ms}ms`);

/** How much room a line has. */
export type Fit = "full" | "short" | "brief" | "tiny";

/** The fit for a line of so many characters, including the time. */
export function fitFor(characters: number): Fit {
  return characters >= 67 ? "full" : characters >= 42 ? "short" : characters >= 27 ? "brief" : "tiny";
}

/** The text ping.exe would print. Smaller fits drop what the pane header shows. */
export function lineText(line: Line, address: string, fit: Fit): string {
  if (isWeb(address)) return webText(line, address, fit);
  const { host, port } = splitPort(address);
  const from = line.from ?? host;
  if (line.kind !== "ok") {
    if (fit === "brief" || fit === "tiny") return t(`brief_${line.kind}`);
    const text = reason(line.kind);
    return fit === "short" || !line.from || line.kind === "refused" ? text : t("lineReply", { from, rest: text });
  }
  if (fit === "tiny") return replyTime(line.ms);
  const time = t("lineTime") + (line.ms < 1 ? "<1ms" : `=${line.ms}ms`);
  if (port !== null) {
    if (fit === "brief") return time;
    return fit === "short" ? t("linePortShort", { rest: time }) : t("linePort", { port, from, rest: time });
  }
  const ttl = line.ttl === null ? "" : `TTL=${line.ttl}`;
  const result = `${time} ${ttl}`.trim();
  if (fit === "brief") return result;
  return fit === "short"
    ? t("lineReplyShort", { rest: result })
    : t("lineReply", { from, rest: `${t("lineBytes")} ${result}` });
}

/** Lines of a web address: the status the site answered with, and the time. */
function webText(line: Line, address: string, fit: Fit): string {
  const status = String(line.status ?? "");
  if (line.kind === "http") {
    return fit === "brief" || fit === "tiny" ? t("brief_http", { status }) : t("lineWebError", { status });
  }
  if (line.kind !== "ok") return fit === "brief" || fit === "tiny" ? t(`brief_${line.kind}`) : reason(line.kind);
  if (fit === "tiny") return replyTime(line.ms);
  const time = t("lineTime") + (line.ms < 1 ? "<1ms" : `=${line.ms}ms`);
  if (fit === "brief") return `${status} ${time}`;
  return fit === "short"
    ? t("lineWebShort", { status, rest: time })
    : t("lineWeb", { host: hostOf(address), status, rest: time });
}

export function incidentStatus(incident: Incident, now = Date.now()): string {
  const time = duration((incident.endedAt ?? now) - incident.startedAt);
  return t(`state_${incident.state}` as Key, { time });
}

export const lostText = (n: number) => (n === 1 ? t("lostOne") : t("lostMany", { n }));

/** A reply time for summaries, or a dash when there is none. */
export const msOrDash = (value: number | null) => (value === null ? "-" : replyTime(Math.round(value)));
