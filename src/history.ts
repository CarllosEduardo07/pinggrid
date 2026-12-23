import { $, h } from "./dom.ts";
import { dateTime, dayName, duration, incidentStatus, lostText, percent, reason, replyTime } from "./format.ts";
import { t, type Key } from "./i18n.ts";
import { byDay, dayOf, dayToTime, type Day } from "./records.ts";
import { renderTimeline, timelineDays, timelineRows } from "./timeline.ts";
import type { Incident, PingRecord } from "./types.ts";

const PAGE = 100;
const FAILURES_PER_DAY = 50;

const tabs = ["live", "days", "failures", "timeline"] as const;
type Tab = (typeof tabs)[number];

/**
 * The summary panel: totals per address and day, and the list of failures. It
 * also switches to the live figures, which LiveView draws.
 */
export class HistoryView {
  private incidents = new Map<string, Incident>();
  private days: Day[] = [];
  private records: PingRecord[] = [];
  /** The date the timeline shows. Empty follows today. */
  private timelineDay = "";
  private tab: Tab = "live";
  private shown = PAGE;
  /** Status texts of failures still going, updated every second. */
  private running: { id: string; status: HTMLElement }[] = [];
  /** The figures of each day on screen, updated without rebuilding the list. */
  private facts = new Map<string, HTMLElement>();
  private openDays = new Set<string>();
  private filter = $<HTMLSelectElement>("history-filter");
  private list = $("history-list");
  private nameOf: (item: { address: string; name: string }) => string;
  private onPick: (incident: Incident) => void;
  /** Shows the pane of an address, if it is open. */
  private onShow: (address: string) => void;

  constructor(
    nameOf: (item: { address: string; name: string }) => string,
    onPick: (incident: Incident) => void,
    onTab: () => void,
    onShow: (address: string) => void,
  ) {
    this.nameOf = nameOf;
    this.onPick = onPick;
    this.onShow = onShow;
    this.filter.addEventListener("change", () => this.restart());
    for (const tab of tabs) {
      $(`tab-${tab}`).addEventListener("click", () => {
        this.tab = tab;
        this.restart();
        onTab();
      });
    }
  }

  get activeCount() {
    return [...this.incidents.values()].filter((i) => i.state === "active").length;
  }

  get incidentList() {
    return [...this.incidents.values()];
  }

  get incidentCount() {
    return this.incidents.size;
  }

  setIncidents(incidents: Incident[]) {
    this.incidents = new Map(incidents.map((i) => [i.id, i]));
    this.render();
  }

  /** Opens the summary on a tab, as the keyboard shortcuts do. */
  showTab(tab: Tab) {
    this.tab = tab;
    this.restart();
  }

  setRecords(records: PingRecord[]) {
    this.records = records;
    this.days = byDay(records);
    if (this.tab === "timeline") return this.render();
    const visible = this.visibleDays();
    const same =
      this.tab !== "days" ||
      (visible.length === this.facts.size && visible.every((day) => this.facts.has(day.key)));
    // Rebuilding would lose the keyboard focus, so only change the figures.
    if (same) for (const day of visible) this.fillFacts(day);
    else this.render();
  }

  update(incident: Incident) {
    const before = this.incidents.get(incident.id);
    this.incidents.set(incident.id, incident);
    if (before?.state === incident.state) this.tick();
    else this.render();
  }

  /** Refreshes the running time of open failures. */
  tick() {
    for (const { id, status } of this.running) {
      const incident = this.incidents.get(id);
      if (incident) status.textContent = this.statusText(incident);
    }
  }

  render() {
    this.renderFilter();
    for (const tab of tabs) $(`tab-${tab}`).setAttribute("aria-pressed", String(tab === this.tab));
    const live = this.tab === "live";
    const clear = $<HTMLButtonElement>("clear-history");
    $("live-list").hidden = !live;
    this.list.hidden = this.filter.hidden = clear.hidden = live;
    clear.disabled = this.incidents.size === 0 && this.days.length === 0;

    const scroll = this.list.scrollTop;
    this.running = [];
    this.facts.clear();
    this.list.replaceChildren();
    if (this.tab === "days") this.renderDays();
    if (this.tab === "failures") this.renderFailures();
    if (this.tab === "timeline") this.renderTimeline();
    this.list.scrollTop = scroll;
  }

  private restart() {
    this.shown = PAGE;
    this.list.scrollTop = 0;
    this.render();
  }

  private matches = (item: { address: string }) => !this.filter.value || item.address === this.filter.value;

  private visibleDays() {
    return this.days.filter(this.matches).slice(0, this.shown);
  }

  private newestIncidents() {
    return [...this.incidents.values()].filter(this.matches).sort((a, b) => b.startedAt - a.startedAt);
  }

  private renderDays() {
    const failures = Map.groupBy(this.newestIncidents(), (i) => `${dayOf(i.startedAt)}/${i.address}`);
    this.renderGroups(this.visibleDays(), (day) => day.day, (day) => this.dayRow(day, failures.get(day.key) ?? []));
    this.renderEnd(this.days.filter(this.matches).length, "noRecords");
  }

  private renderFailures() {
    const incidents = this.newestIncidents();
    this.renderGroups(incidents.slice(0, this.shown), (i) => dayOf(i.startedAt), (i) => this.incidentRow(i));
    this.renderEnd(incidents.length, "noFailures");
  }

  private renderTimeline() {
    const days = timelineDays(this.records.filter(this.matches), this.newestIncidents());
    const today = dayOf(Date.now());
    const day = this.timelineDay || today;
    const index = days.indexOf(day);
    // Days are newest first, so "earlier" is further down the list.
    const earlier = index < 0 ? days.find((d) => d < day) : days[index + 1];
    const later = index < 0 ? days.findLast((d) => d > day) : days[index - 1];
    const focused = (document.activeElement as HTMLElement | null)?.dataset.nav;
    const go = (target: string | undefined, key: Key, nav: string, icon: string) => {
      const button = h("button", { class: "icon", type: "button", "data-nav": nav, disabled: !target }, icon);
      button.title = t(key);
      button.setAttribute("aria-label", t(key));
      button.addEventListener("click", () => {
        this.timelineDay = target === today ? "" : (target ?? "");
        this.render();
      });
      return button;
    };
    const nav = h(
      "div",
      { class: "timeline-nav" },
      go(earlier, "dayEarlier", "earlier", "\uE76B"),
      go(day === today ? undefined : today, "dayToday", "today", "\uE823"),
      go(later, "dayLater", "later", "\uE76C"),
    );
    const rows = timelineRows(this.records.filter(this.matches), this.newestIncidents(), day, this.nameOf);
    this.list.append(nav, renderTimeline(rows, day, this.onPick, this.onShow));
    if (focused) this.list.querySelector<HTMLElement>(`[data-nav="${focused}"]`)?.focus();
  }

  private renderGroups<T>(items: T[], dayFor: (item: T) => string, row: (item: T) => HTMLElement) {
    for (const [day, group] of Map.groupBy(items, dayFor)) {
      this.list.append(h("h3", {}, dayName(dayToTime(day))), ...group.map(row));
    }
  }

  private renderEnd(total: number, empty: Key) {
    if (total === 0) this.list.append(h("p", { class: "hint" }, t(empty)));
    if (total <= this.shown) return;
    const more = () => {
      this.shown += PAGE;
      this.render();
    };
    this.list.append(h("button", { class: "quiet", click: more }, t("showMore")));
  }

  private dayRow(day: Day, failures: Incident[]) {
    const name = this.nameOf(day);
    const facts = h("dl");
    this.facts.set(day.key, facts);
    this.fillFacts(day);
    const row = h(
      "details",
      { class: "day", open: this.openDays.has(day.key) },
      h(
        "summary",
        {},
        h("strong", {}, name),
        h("span", {}, name === day.address ? "" : day.address),
        facts,
      ),
      ...failures.slice(0, FAILURES_PER_DAY).map((i) => this.incidentRow(i)),
    );
    if (failures.length === 0) row.append(h("p", { class: "hint" }, t("noFailuresThatDay")));
    row.addEventListener("toggle", () => {
      if (row.open) this.openDays.add(day.key);
      else this.openDays.delete(day.key);
    });
    row.querySelector("summary")!.addEventListener("click", () => this.onShow(day.address));
    return row;
  }

  private fillFacts(day: Day) {
    const ms = (value: number | null) => (value === null ? "-" : replyTime(Math.round(value)));
    const pairs: [Key, string, boolean?][] = [
      ["factActive", duration(day.activeMs)],
      ["factFailures", String(day.failures), day.failures > 0],
      ["factDown", duration(day.downMs), day.downMs > 0],
      ["factLost", t("factLostValue", { lost: day.lost, sent: day.sent, percent: percent(day.lost, day.sent) })],
      ["factAvg", ms(day.avg)],
      ["factMax", ms(day.max)],
      ["factMin", ms(day.min)],
    ];
    this.facts
      .get(day.key)
      ?.replaceChildren(
        ...pairs.flatMap(([key, value, bad]) => [h("dt", {}, t(key)), h("dd", { class: bad ? "bad" : "" }, value)]),
      );
  }

  private statusText(incident: Incident) {
    return `${incidentStatus(incident)}, ${lostText(incident.lost)}`;
  }

  private incidentRow(incident: Incident) {
    const status = h("span", {}, this.statusText(incident));
    if (incident.state === "active") this.running.push({ id: incident.id, status });
    return h(
      "button",
      { class: `incident ${incident.state}`, click: () => this.onPick(this.incidents.get(incident.id) ?? incident) },
      h("strong", {}, this.nameOf(incident)),
      h("time", {}, dateTime(incident.startedAt)),
      h("span", {}, reason(incident.kind)),
      status,
    );
  }

  private renderFilter() {
    const names = new Map([...this.days, ...this.newestFirst()].map((i) => [i.address, this.nameOf(i)]));
    const selected = names.has(this.filter.value) ? this.filter.value : "";
    this.filter.replaceChildren(
      h("option", { value: "" }, t("allAddresses")),
      ...[...names].map(([address, name]) =>
        h("option", { value: address }, name === address ? address : `${name} (${address})`),
      ),
    );
    this.filter.value = selected;
  }

  private newestFirst() {
    return [...this.incidents.values()].reverse();
  }
}
