import { hostOf, isWeb, splitPort, splitSource } from "./address.ts";
import { rowHeight, textSizes } from "./appearance.ts";
import { h, iconButton, icons, label, popMenu, tip } from "./dom.ts";
import { clock, date, duration, fitFor, lineText, msOrDash, percent, replyTime, type Fit } from "./format.ts";
import { t, type Key } from "./i18n.ts";
import { fileOf } from "./pinglog.ts";
import { dayOf } from "./records.ts";
import { cardOf, crossesRanges } from "./sources.ts";
import { Spark } from "./spark.ts";
import type { Line } from "./types.ts";

/** About 5 hours at one ping per second. */
const MAX_ENTRIES = 20_000;
const TRIM = 1_000;
/** Below this width the header only has room for a short status. */
const NARROW = 470;
/** Width of a Cascadia Mono character relative to its size. */
const CHARACTER = 0.586;
/** Side padding plus the scrollbar. */
const MARGINS = 34;
/** Replies averaged to decide that an address is slow. The tray uses the same rule. */
const SLOW_WINDOW = 5;
const SLOW_MIN = 3;
/** Pings looked at to measure loss, and how many are needed first. */
const LOSS_WINDOW = 50;
const LOSS_MIN = 20;
/** Failures in a row up to this are loss; longer runs are an outage, alerted apart. */
const LOSS_RUN = 2;

type Entry = { line: Line } | { note: Key; ts: number; ip?: string };

export type PaneState = "wait" | "ok" | "slow" | "fail" | "paused";

export interface PaneActions {
  toggle(): void;
  close(): void;
  expand(): void;
  save(): void;
  clear(): void;
  keep(): void;
  trace(): void;
  /** Sends the ping through the router, or straight again. */
  detour(on: boolean): void;
  mute(): void;
  /** Opens the menu about saving to files, under the button. */
  log(button: HTMLElement): void;
}

export class Pane {
  readonly address: string;
  readonly el: HTMLElement;
  /** The header, which the user drags to move the pane. */
  readonly handle: HTMLElement;
  running = true;
  /** Whether this ping goes to the history when cleared or closed. */
  keep = true;

  private entries: Entry[] = [];
  /** Times of the first line of each failure still in the buffer. */
  private failures: number[] = [];
  private failingSince: number | null = null;
  private sent = 0;
  private lost = 0;
  private failureCount = 0;
  private replies = 0;
  private total = 0;
  private min = Infinity;
  private max = 0;
  private last: number | null = null;
  private recent: number[] = [];
  /** Whether each of the latest pings was answered, oldest first. */
  private outcomes: boolean[] = [];
  private slowMs = 0;
  /** Alerts are off until this time; 0 until turned back on; null when on. */
  private mutedUntil: number | null = null;

  private following = true;
  private fit: Fit = "full";
  private narrow = false;
  private textSize = textSizes.normal;
  private rowHeight = rowHeight(textSizes.normal);
  private marked: number | null = null;
  private visited: number | null = null;
  private dirty = false;
  private ip: string | null = null;
  /** Whether the title is a name the user gave, not the address. */
  private named = false;
  /** This computer's address the ping leaves from. */
  private own: string | null = null;
  /** The one the terminal already shows. */
  private notedOwn: string | null = null;
  /** The router a route made just for this target goes through. */
  private router: string | null = null;
  /** Whether answers seem lost between two ranges, which the app can fix. */
  private lostBetween = false;
  private fixing = false;
  /** The folder of the text files, or null when lines are not saved. */
  private logFolder: string | null = null;
  private day = "";

  private spark = new Spark();
  private title = h("strong");
  private from = h("span", { class: "from", hidden: true });
  private subtitle = h("span", { class: "address" });
  private badge = h("span", { class: "kind-badge" });
  private now = h("span", { class: "now" });
  private rows = h("div", { class: "rows" });
  private spacer = h("div", {}, this.rows);
  private term = h("div", { class: "term", tabindex: 0 }, this.spacer);
  private tail: HTMLButtonElement;
  private fix: HTMLButtonElement;
  private routerBadge: HTMLButtonElement;
  private stats = h("div", { class: "stats" });
  private failureText = h("span");
  private failureNav: HTMLElement;
  private notSaved = h("span", { class: "not-saved" });
  private muteBadge = h("span", { class: "muted-badge", hidden: true });
  private buttons: Record<
    "save" | "trace" | "mute" | "more" | "toggle" | "expand" | "close" | "keep" | "log" | "clear" | "up" | "down",
    HTMLButtonElement
  >;
  private observer: ResizeObserver;

  constructor(address: string, actions: PaneActions) {
    this.address = address;
    this.buttons = {
      save: iconButton("save", actions.save),
      trace: iconButton("route", actions.trace),
      mute: iconButton("bell", actions.mute),
      more: iconButton("more", () => this.openMore()),
      toggle: iconButton("pause", actions.toggle),
      expand: iconButton("expand", actions.expand),
      close: iconButton("close", actions.close),
      keep: iconButton("keep", actions.keep),
      log: iconButton("report", () => actions.log(this.buttons.log)),
      clear: iconButton("clear", actions.clear),
      up: iconButton("up", () => this.step(-1)),
      down: iconButton("down", () => this.step(1)),
    };
    this.tail = h("button", { class: "tail", type: "button", hidden: true, click: () => this.follow() });
    this.fix = h("button", { class: "fix", type: "button", hidden: true, click: () => actions.detour(true) });
    this.routerBadge = h("button", { class: "router-badge", type: "button", hidden: true, click: () => actions.detour(false) });
    this.failureNav = h("div", { class: "failure-nav", hidden: true }, this.failureText, this.buttons.up, this.buttons.down);
    this.handle = h(
      "header",
      { draggable: "true" },
      h(
        "div",
        { class: "head" },
        h("i", { class: "state-dot" }),
        h("div", { class: "who" }, this.title),
        this.now,
        h(
          "div",
          { class: "tools" },
          this.buttons.save,
          this.buttons.trace,
          this.buttons.mute,
          this.buttons.more,
          this.buttons.toggle,
          this.buttons.expand,
          this.buttons.close,
        ),
      ),
      h("div", { class: "way" }, this.from, this.subtitle, this.badge, this.routerBadge, this.muteBadge),
      this.spark.el,
    );
    this.handle.addEventListener("dblclick", (e) => {
      if (!(e.target as HTMLElement).closest("button")) actions.expand();
    });
    this.el = h(
      "section",
      { class: "pane", "data-state": "wait", "data-address": address },
      this.handle,
      h("div", { class: "screen" }, this.term, this.tail, this.fix),
      h("footer", {}, this.stats, this.failureNav, this.notSaved, this.buttons.log, this.buttons.keep, this.buttons.clear),
    );
    this.term.addEventListener("scroll", () => {
      this.following = this.atEnd();
      this.schedule();
    });
    for (const tool of [this.buttons.save, this.buttons.trace, this.buttons.mute]) tool.classList.add("extra-tool");
    this.buttons.more.classList.add("more-tool");
    this.observer = new ResizeObserver(() => this.measure());
    this.observer.observe(this.term);
  }

  /** On narrow panes the less used tools wait in this menu. */
  private openMore() {
    const tools = [this.buttons.save, this.buttons.trace, this.buttons.mute].filter((b) => !b.hidden);
    popMenu(
      this.buttons.more,
      tools.map((button) => ({ icon: button.textContent ?? "", text: button.title, run: () => button.click() })),
    );
  }

  private measure() {
    const width = this.el.clientWidth;
    // The status grows with the text, between the limits in the stylesheet.
    this.narrow = width < NARROW * (Math.min(20, Math.max(14, this.textSize)) / 14);
    this.fit = fitFor((width - MARGINS) / (this.textSize * CHARACTER));
    this.schedule();
  }

  /** The stylesheet takes the same size from the root element. */
  setTextSize(size: number) {
    if (size === this.textSize) return;
    const top = this.term.scrollTop / this.rowHeight;
    this.textSize = size;
    this.rowHeight = rowHeight(size);
    this.spacer.style.height = `${this.entries.length * this.rowHeight}px`;
    if (!this.following) this.term.scrollTop = top * this.rowHeight;
    this.measure();
  }

  /** Average reply time above which the address counts as slow. 0 is off. */
  setSlow(ms: number) {
    this.slowMs = ms;
    this.spark.setSlow(ms);
    this.schedule();
  }

  destroy() {
    this.observer.disconnect();
    this.el.remove();
  }

  /** Writes every label again, after a change of name or language. */
  relabel(name: string | null, expanded: boolean) {
    const { port } = splitPort(this.address);
    this.badge.textContent = isWeb(this.address) ? t("webBadge") : port === null ? "" : t("tcpBadge");
    this.badge.hidden = this.badge.textContent === "";
    this.named = name !== null;
    this.title.textContent = name ?? splitSource(this.address).base;
    this.renderWay();
    this.renderRouter();
    this.renderLog();
    this.el.setAttribute("aria-label", name ?? this.address);
    this.buttons.save.hidden = name !== null;
    label(this.buttons.save, "savePane");
    label(this.buttons.trace, "traceRoute");
    label(this.buttons.more, "moreTools");
    this.renderMute();
    label(this.buttons.toggle, this.running ? "pause" : "resume");
    this.buttons.toggle.textContent = this.running ? icons.pause : icons.play;
    label(this.buttons.expand, expanded ? "shrink" : "expand");
    this.buttons.expand.textContent = expanded ? icons.shrink : icons.expand;
    label(this.buttons.close, "close");
    label(this.buttons.clear, "clearPane");
    label(this.buttons.keep, this.keep ? "keepOn" : "keepOff");
    this.buttons.keep.classList.toggle("off", !this.keep);
    this.notSaved.hidden = this.keep;
    this.notSaved.textContent = t("notSaved");
    label(this.buttons.up, "previousFailure");
    label(this.buttons.down, "nextFailure");
    this.handle.title = t("dragHint");
    this.tail.textContent = t("backToEnd");
    this.schedule();
  }

  /** The line under the name: the address it leaves from and where it goes. */
  private renderWay() {
    const { base, source } = splitSource(this.address);
    const own = source ?? this.own;
    this.from.hidden = own === null;
    this.from.classList.toggle("chosen", source !== null);
    if (own !== null) {
      this.from.replaceChildren(h("span", { class: "from-label" }, `${t("statOwn")} `), h("b", {}, own));
      const card = cardOf(own);
      tip(this.from, t(source === null ? "ownAutoTip" : "ownChosenTip", { ip: own, card: card ? ` (${card})` : "" }));
    }
    const found = this.ip !== null && this.ip !== hostOf(this.address) ? this.ip : null;
    const target = found ? `${base} [${found}]` : base;
    // Without a name, the title already has the address.
    this.subtitle.textContent = found && !this.named ? found : target;
    this.subtitle.classList.toggle("after-own", own !== null);
    this.subtitle.title = target;
  }

  /** The address of this computer the ping leaves from now. */
  leavesFrom(ip: string) {
    this.own = ip;
    this.renderWay();
    if (ip === this.notedOwn) return this.schedule();
    this.notedOwn = ip;
    this.add({ note: "lineOwn", ts: Date.now(), ip });
  }

  /** The address being pinged, once known. */
  get targetIp() {
    return this.ip;
  }

  /** The router a route made just for this target goes through, or null. */
  setRouter(router: string | null) {
    this.router = router;
    this.renderRouter();
  }

  /** Writes a line of the app itself among the answers. */
  say(note: Key) {
    this.add({ note, ts: Date.now() });
  }

  /** While Windows asks for permission and the new way is tested. */
  setFixing(fixing: boolean) {
    this.fixing = fixing;
    this.renderRouter();
  }

  private renderRouter() {
    this.fix.hidden = !this.lostBetween || this.router !== null;
    this.fix.disabled = this.fixing;
    this.fix.textContent = t(this.fixing ? "fixingRoute" : "fixRoute");
    this.routerBadge.hidden = this.router === null;
    this.routerBadge.disabled = this.fixing;
    this.routerBadge.textContent = t("routerBadge");
    if (this.router !== null) tip(this.routerBadge, t("routerBadgeTip", { router: this.router }));
  }

  /** Where the lines are being saved, or null when they are not. */
  setLog(folder: string | null) {
    this.logFolder = folder;
    this.renderLog();
  }

  private renderLog() {
    const button = this.buttons.log;
    button.classList.toggle("saving", this.logFolder !== null);
    button.setAttribute("aria-label", t(this.logFolder === null ? "logOffLabel" : "logOnLabel"));
    tip(button, this.logFolder === null ? t("logOffTip") : t("logOnTip", { file: fileOf(this.logFolder, this.address) }));
  }

  /** Shows that alerts are off. `until` 0 means until turned back on. */
  setMuted(until: number | null) {
    this.mutedUntil = until;
    this.renderMute();
  }

  get muted() {
    return this.mutedUntil !== null;
  }

  private renderMute() {
    const until = this.mutedUntil;
    this.muteBadge.hidden = until === null;
    this.muteBadge.textContent = until === null ? "" : until === 0 ? t("mutedBadge") : t("mutedUntil", { time: clock(until).slice(0, 5) });
    this.buttons.mute.textContent = until === null ? icons.bell : icons.bellOff;
    this.buttons.mute.classList.toggle("on", until !== null);
    label(this.buttons.mute, until === null ? "mute" : "unmuteHint");
  }

  /** Lost and sent among the latest pings, leaving out outages. Null while there are too few. */
  get recentLoss(): { lost: number; sent: number } | null {
    if (this.outcomes.length < LOSS_MIN) return null;
    let lost = 0;
    let run = 0;
    for (const answered of [...this.outcomes, true]) {
      if (!answered) run += 1;
      else {
        if (run <= LOSS_RUN) lost += run;
        run = 0;
      }
    }
    return { lost, sent: this.outcomes.length };
  }

  setRunning(running: boolean) {
    if (running === this.running) return;
    this.running = running;
    this.failingSince = null;
    this.last = null;
    this.recent = [];
    this.outcomes = [];
    this.add({ note: running ? "lineResumed" : "linePaused", ts: Date.now() });
  }

  resolved(ip: string) {
    if (ip === this.ip) return;
    this.ip = ip;
    this.renderWay();
    const { host, port } = splitPort(this.address);
    const note: Key = isWeb(this.address)
      ? "lineHeaderWeb"
      : port !== null
        ? "lineHeaderPort"
        : ip === host
          ? "lineHeader"
          : "lineHeaderResolved";
    this.add({ note, ts: Date.now(), ip });
  }

  push(line: Line) {
    const day = dayOf(line.ts);
    if (day !== this.day) {
      this.day = day;
      this.renderLog();
      this.add({ note: "lineDate", ts: line.ts });
    }
    this.sent += 1;
    this.outcomes.push(line.kind === "ok");
    if (this.outcomes.length > LOSS_WINDOW) this.outcomes.shift();
    if (line.kind === "ok") {
      if (this.lostBetween) {
        this.lostBetween = false;
        this.renderRouter();
      }
      this.replies += 1;
      this.total += line.ms;
      this.min = Math.min(this.min, line.ms);
      this.max = Math.max(this.max, line.ms);
      this.last = line.ms;
      this.failingSince = null;
      this.recent.push(line.ms);
      if (this.recent.length > SLOW_WINDOW) this.recent.shift();
      this.spark.push(line.ms);
    } else {
      if (line.kind === "net" && this.failingSince === null && splitSource(this.address).source !== null) {
        this.add({ note: "lineNoWay", ts: line.ts });
      }
      if (line.kind === "timeout" && this.failingSince === null) this.explainTimeout(line.ts);
      this.lost += 1;
      this.last = null;
      this.recent = [];
      this.spark.push(null);
      if (this.failingSince === null) {
        this.failingSince = line.ts;
        this.failures.push(line.ts);
        this.failureCount += 1;
      }
    }
    this.add({ line });
  }

  /** Says why a target that never answered may be silent: the answer gets lost between two ranges. */
  private explainTimeout(ts: number) {
    const { source } = splitSource(this.address);
    if (this.replies > 0 || this.router !== null || source === null || this.ip === null) return;
    if (!crossesRanges(source, this.ip)) return;
    this.lostBetween = true;
    this.renderRouter();
    this.add({ note: "lineOtherRange", ts });
    this.add({ note: "lineOtherRangeWhy", ts });
    this.add({ note: "lineOtherRangeFix", ts });
  }

  /** Average of the latest replies, or null while there are too few. */
  get recentAverage(): number | null {
    if (this.recent.length < SLOW_MIN) return null;
    return this.recent.reduce((a, b) => a + b, 0) / this.recent.length;
  }

  get state(): PaneState {
    if (!this.running) return "paused";
    if (this.failingSince !== null) return "fail";
    if (this.last === null) return "wait";
    const average = this.recentAverage;
    return this.slowMs > 0 && average !== null && average > this.slowMs ? "slow" : "ok";
  }

  get figures() {
    const any = this.replies > 0;
    return {
      sent: this.sent,
      lost: this.lost,
      failures: this.failureCount,
      min: any ? this.min : null,
      avg: any ? this.total / this.replies : null,
      max: any ? this.max : null,
    };
  }

  /** The latest reply time, or why there is none. */
  status(short = false): string {
    const state = this.state;
    if (state === "paused") return t("paused");
    if (state === "fail") {
      const time = duration(Date.now() - this.failingSince!);
      return short ? time : t("noReplyFor", { time });
    }
    return this.last === null ? t("waiting") : replyTime(this.last);
  }

  /** Scrolls to the line sent at `ts`. Returns false if it is gone. */
  goTo(ts: number): boolean {
    const index = this.entries.findLastIndex((e) => "line" in e && e.line.ts === ts);
    if (index < 0) return false;
    this.marked = ts;
    this.visited = ts;
    this.spacer.style.height = `${this.entries.length * this.rowHeight}px`;
    this.term.scrollTop = index * this.rowHeight - this.term.clientHeight / 3;
    this.following = this.atEnd();
    this.schedule();
    return true;
  }

  schedule() {
    if (this.dirty) return;
    this.dirty = true;
    requestAnimationFrame(() => {
      this.dirty = false;
      this.render();
    });
  }

  /** Starts over. The line that says what is being pinged comes again. */
  clear() {
    this.entries = [];
    this.failures = [];
    this.failingSince = null;
    this.last = null;
    this.recent = [];
    this.outcomes = [];
    this.ip = null;
    this.lostBetween = false;
    this.renderRouter();
    this.notedOwn = null;
    this.day = "";
    this.sent = this.lost = this.failureCount = this.replies = this.total = this.max = 0;
    this.min = Infinity;
    this.visited = null;
    this.spark.clear();
    this.follow();
  }

  private follow() {
    this.following = true;
    this.marked = null;
    this.visited = null;
    this.schedule();
  }

  private step(direction: -1 | 1) {
    const from = this.visited ?? Infinity;
    const next =
      direction < 0 ? this.failures.findLast((ts) => ts < from) : this.failures.find((ts) => ts > from);
    if (next !== undefined) this.goTo(next);
  }

  private add(entry: Entry) {
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES + TRIM) {
      this.entries.splice(0, TRIM);
      const first = this.entries.find((e) => "line" in e);
      const oldest = first && "line" in first ? first.line.ts : 0;
      this.failures = this.failures.filter((ts) => ts >= oldest);
      if (!this.following) this.term.scrollTop -= TRIM * this.rowHeight;
    }
    this.schedule();
  }

  private atEnd() {
    return this.term.scrollTop + this.term.clientHeight >= this.entries.length * this.rowHeight - this.rowHeight;
  }

  /** True while the user is selecting text here, so it must not be replaced. */
  private selecting() {
    const selection = getSelection();
    return selection !== null && !selection.isCollapsed && this.rows.contains(selection.anchorNode);
  }

  private render() {
    this.el.dataset.state = this.state;
    this.renderSummary();
    this.spark.draw();
    if (this.selecting()) return;

    this.spacer.style.height = `${this.entries.length * this.rowHeight}px`;
    if (this.following) this.term.scrollTop = this.term.scrollHeight;
    this.tail.hidden = this.following;

    const first = Math.max(0, Math.floor(this.term.scrollTop / this.rowHeight) - 2);
    const count = Math.ceil(this.term.clientHeight / this.rowHeight) + 4;
    this.rows.style.transform = `translateY(${first * this.rowHeight}px)`;
    this.rows.replaceChildren(...this.entries.slice(first, first + count).map((e) => this.row(e)));
  }

  private row(entry: Entry) {
    if ("note" in entry) {
      const { port } = splitPort(this.address);
      return h("div", { class: "row note" }, t(entry.note, {
        address: isWeb(this.address) ? this.address : hostOf(this.address),
        port: port ?? "",
        ip: entry.ip ?? "",
        date: date(entry.ts),
      }));
    }
    const { line } = entry;
    const slow = line.kind === "ok" && this.slowMs > 0 && line.ms > this.slowMs;
    const row = h(
      "div",
      { class: line.kind === "ok" ? (slow ? "row slow" : "row") : "row failed" },
      h("time", {}, clock(line.ts)),
      ` ${lineText(line, this.address, this.fit)}`,
    );
    if (line.ts === this.marked) row.classList.add("marked");
    return row;
  }

  private renderSummary() {
    this.now.textContent = this.status(this.narrow);
    const { sent, lost, min, avg, max } = this.figures;
    const pairs: [Key, string, string][] = [
      ["statSent", String(sent), "sent"],
      ["statLost", `${lost} (${percent(lost, sent)})`, lost > 0 ? "bad" : "lost"],
      ...(this.own === null ? [] : [["statOwn", this.own, "own"] as [Key, string, string]]),
      ["statMin", msOrDash(min), "extra"],
      ["statAvg", msOrDash(avg), "average"],
      ["statMax", msOrDash(max), "extra"],
    ];
    this.stats.replaceChildren(
      ...pairs.map(([key, value, cls]) => h("span", { class: cls }, `${t(key)} `, h("b", {}, value))),
    );

    const n = this.failures.length;
    this.failureNav.hidden = n === 0;
    this.failureText.textContent = n === 1 ? t("failuresOne") : t("failuresMany", { n });
  }
}
