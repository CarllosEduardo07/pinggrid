import { clock, date, reason } from "./format.ts";
import { locale, t, type Key } from "./i18n.ts";
import { dayOf, type Day } from "./records.ts";
import type { Incident } from "./types.ts";

export const periods = ["today", "week", "month", "all"] as const;
export type Period = (typeof periods)[number];
export type ReportKind = "days" | "failures" | "pings";

const DAYS: Record<Period, number | null> = { today: 1, week: 7, month: 30, all: null };

/** The first date a period covers, or null for everything. */
export function firstDay(period: Period, now = Date.now()): string | null {
  const days = DAYS[period];
  if (days === null) return null;
  const start = new Date(now);
  start.setDate(start.getDate() - (days - 1));
  return dayOf(start.getTime());
}

/** Excel in Portuguese reads `;` and decimal commas; in English, `,` and dots. */
export const separator = () => (locale() === "pt-BR" ? ";" : ",");

function number(value: number, digits = 0): string {
  return new Intl.NumberFormat(locale(), { maximumFractionDigits: digits, useGrouping: false }).format(value);
}

/** Hours:minutes:seconds, which spreadsheets read as a duration. */
export function clockDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(total / 3600)}:${two(Math.floor(total / 60) % 60)}:${two(total % 60)}`;
}

/**
 * Quotes a cell when needed. A leading = + - or @ would make a spreadsheet run
 * the cell as a formula, so such text gets an apostrophe in front.
 */
function cell(value: string | number, sep: string): string {
  let text = String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return text.includes(sep) || /["\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function table(header: Key[], rows: (string | number)[][]): string {
  const sep = separator();
  const lines = [header.map((key) => t(key)), ...rows].map((row) => row.map((v) => cell(v, sep)).join(sep));
  return lines.join("\r\n") + "\r\n";
}

export function daysReport(days: Day[], nameOf: (day: Day) => string, period: Period, now = Date.now()): string {
  const from = firstDay(period, now);
  const rows = days
    .filter((day) => from === null || day.day >= from)
    .map((day) => [
      date(new Date(`${day.day}T12:00`).getTime()),
      nameOf(day),
      day.address,
      clockDuration(day.activeMs),
      clockDuration(day.downMs),
      day.sent,
      day.lost,
      number(day.sent ? (day.lost / day.sent) * 100 : 0, 1),
      day.failures,
      day.min === null ? "" : day.min,
      day.avg === null ? "" : number(day.avg),
      day.max === null ? "" : day.max,
    ]);
  return table(
    ["colDate", "colName", "colAddress", "factActive", "factDown", "statSent", "statLost", "colLostPercent",
      "factFailures", "colMin", "colAvg", "colMax"],
    rows,
  );
}

export function failuresReport(
  incidents: Incident[],
  nameOf: (incident: Incident) => string,
  period: Period,
  now = Date.now(),
): string {
  const from = firstDay(period, now);
  const rows = incidents
    .filter((i) => from === null || dayOf(i.startedAt) >= from)
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((i) => [
      `${date(i.startedAt)} ${clock(i.startedAt)}`,
      i.endedAt === null ? "" : `${date(i.endedAt)} ${clock(i.endedAt)}`,
      clockDuration((i.endedAt ?? now) - i.startedAt),
      nameOf(i),
      i.address,
      reason(i.kind),
      i.lost,
      t(`colState_${i.state}`),
    ]);
  return table(["colStart", "colEnd", "colDuration", "colName", "colAddress", "colReason", "colLostPackets", "colState"], rows);
}
