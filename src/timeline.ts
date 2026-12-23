import { h } from "./dom.ts";
import { clock, dayName, duration, percent, reason } from "./format.ts";
import { t } from "./i18n.ts";
import { dayOf, dayToTime } from "./records.ts";
import type { Incident, PingRecord } from "./types.ts";

export interface Span {
  from: number;
  to: number;
}

export interface TimelineRow {
  address: string;
  name: string;
  /** When the address was watched that day. */
  watched: Span[];
  /** When it did not answer, with the failure each part belongs to. */
  outages: (Span & { incident: Incident })[];
  watchedMs: number;
  downMs: number;
}

/** Start and end of a local date, even on daylight saving days. */
export function dayBounds(day: string): Span {
  const noon = new Date(dayToTime(day));
  const from = new Date(noon).setHours(0, 0, 0, 0);
  const to = new Date(noon).setHours(24, 0, 0, 0);
  return { from, to };
}

const clip = (span: Span, bounds: Span): Span | null => {
  const from = Math.max(span.from, bounds.from);
  const to = Math.min(span.to, bounds.to);
  return to > from ? { from, to } : null;
};

/** Joins spans that touch or overlap. */
function merge(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const span of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else out.push({ ...span });
  }
  return out;
}

const total = (spans: Span[]) => spans.reduce((sum, s) => sum + s.to - s.from, 0);

/** What each address did on a date, from the runs and the failures. */
export function timelineRows(
  records: PingRecord[],
  incidents: Incident[],
  day: string,
  nameOf: (item: { address: string; name: string }) => string,
  now = Date.now(),
): TimelineRow[] {
  const bounds = dayBounds(day);
  const rows = new Map<string, TimelineRow>();
  const row = (item: { address: string; name: string }) => {
    let found = rows.get(item.address);
    if (!found) {
      found = { address: item.address, name: nameOf(item), watched: [], outages: [], watchedMs: 0, downMs: 0 };
      rows.set(item.address, found);
    }
    return found;
  };
  for (const record of records) {
    const span = clip({ from: record.startedAt, to: record.endedAt }, bounds);
    if (span) row(record).watched.push(span);
  }
  for (const incident of incidents) {
    const span = clip({ from: incident.startedAt, to: incident.endedAt ?? now }, bounds);
    if (span) row(incident).outages.push({ ...span, incident });
  }
  for (const item of rows.values()) {
    item.watched = merge([...item.watched, ...item.outages]);
    item.watchedMs = total(item.watched);
    item.downMs = total(merge(item.outages));
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Dates that have something to show, newest first. */
export function timelineDays(records: PingRecord[], incidents: Incident[]): string[] {
  const days = new Set([...records.map((r) => r.day), ...incidents.map((i) => dayOf(i.startedAt))]);
  return [...days].sort().reverse();
}

const HOURS = [0, 3, 6, 9, 12, 15, 18, 21, 24];

/** Draws one bar of 24 hours per address. */
export function renderTimeline(
  rows: TimelineRow[],
  day: string,
  onPick: (incident: Incident) => void,
  onShow: (address: string) => void,
): HTMLElement {
  const bounds = dayBounds(day);
  const length = bounds.to - bounds.from;
  const place = (span: Span) => ({
    style: `left:${((span.from - bounds.from) / length) * 100}%;width:${((span.to - span.from) / length) * 100}%`,
  });
  const axis = h(
    "div",
    { class: "axis" },
    ...HOURS.map((hour) => h("span", { style: `left:${(hour / 24) * 100}%` }, `${hour}h`)),
  );
  const items = rows.map((row) => {
    const watched = row.watched.map((span) => h("i", { class: "watched", ...place(span) }));
    const outages = row.outages.map((span) => {
      const text = t("timelineOutage", {
        from: clock(span.from),
        to: clock(span.to),
        time: duration(span.to - span.from),
        reason: reason(span.incident.kind),
      });
      const mark = h("button", { class: "outage", type: "button", title: text, "aria-label": text, ...place(span) });
      mark.addEventListener("click", () => onPick(span.incident));
      return mark;
    });
    const up = row.watchedMs - row.downMs;
    return h(
      "div",
      { class: "line" },
      h(
        "button",
        { class: "who", type: "button", click: () => onShow(row.address) },
        h("strong", {}, row.name),
        h("span", {}, t("timelineUp", { percent: percent(up, row.watchedMs) })),
      ),
      h("div", { class: "track" }, ...watched, ...outages),
    );
  });
  return h(
    "div",
    { class: "timeline" },
    h("h3", {}, dayName(dayToTime(day))),
    h(
      "p",
      { class: "legend" },
      h("i", { class: "watched" }),
      t("legendWatched"),
      h("i", { class: "outage" }),
      t("legendOutage"),
      h("i", {}),
      t("legendNone"),
    ),
    ...(rows.length ? [axis, ...items] : [h("p", { class: "hint" }, t("timelineEmpty"))]),
  );
}
