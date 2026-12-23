import type { PingRecord } from "./types.ts";

/** Everything one address did on one date. */
export interface Day {
  key: string;
  day: string;
  address: string;
  name: string;
  endedAt: number;
  activeMs: number;
  downMs: number;
  sent: number;
  lost: number;
  failures: number;
  avg: number | null;
  min: number | null;
  max: number | null;
}

const two = (n: number) => String(n).padStart(2, "0");

/** The local date of a moment, in the format the records use. */
export function dayOf(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** Midday avoids the hour that daylight saving changes can skip. */
export function dayToTime(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date, 12).getTime();
}

/** Joins the runs of each address on each date. Newest first. */
export function byDay(records: PingRecord[]): Day[] {
  const groups = Map.groupBy(records, (r) => `${r.day}/${r.address}`);
  const days = [...groups].map(([key, runs]): Day => {
    const sum = (pick: (r: PingRecord) => number) => runs.reduce((total, r) => total + pick(r), 0);
    const known = (pick: (r: PingRecord) => number | null) => runs.map(pick).filter((ms) => ms !== null);
    const latest = runs.reduce((a, b) => (b.endedAt > a.endedAt ? b : a));
    const [sent, lost] = [sum((r) => r.sent), sum((r) => r.lost)];
    const [lows, highs] = [known((r) => r.rttMin), known((r) => r.rttMax)];
    return {
      key,
      day: latest.day,
      address: latest.address,
      name: latest.name,
      endedAt: latest.endedAt,
      activeMs: sum((r) => r.activeMs),
      downMs: sum((r) => r.downMs),
      sent,
      lost,
      failures: sum((r) => r.failures),
      avg: sent > lost ? sum((r) => r.rttSum) / (sent - lost) : null,
      min: lows.length ? Math.min(...lows) : null,
      max: highs.length ? Math.max(...highs) : null,
    };
  });
  // Within a date, order by address so rows hold still while pings run.
  return days.sort((a, b) => b.day.localeCompare(a.day) || a.address.localeCompare(b.address));
}
