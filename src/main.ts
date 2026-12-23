import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { parseAddress, splitPort, splitSource, withSource } from "./address.ts";
import { beep, notifySystem, setupEvents, toast, translateEvents } from "./alerts.ts";
import { colorOf, rowHeight, textSizeOf, textSizes } from "./appearance.ts";
import {
  excerptDialog,
  muteDialog,
  partsDialog,
  reportDialog,
  settingsDialog,
  updateError,
  targetDialog,
  type DataAction,
} from "./dialogs.ts";
import { $, confirmModal, h, iconButton, icons, installTips, label, popMenu } from "./dom.ts";
import { dateTime, duration, percent, reason, replyTime } from "./format.ts";
import { HistoryView } from "./history.ts";
import { locale, setLanguage, t, template, type Key, type Language } from "./i18n.ts";
import { layoutFor } from "./layout.ts";
import { LiveView } from "./live.ts";
import { Pane, type PaneState } from "./pane.ts";
import { fileOf, loadPlace, logTexts, type LogPlace } from "./pinglog.ts";
import { byDay, dayOf } from "./records.ts";
import { daysReport, failuresReport, firstDay, separator, type Period, type ReportKind } from "./report.ts";
import { routeDialog } from "./route.ts";
import { NetworkView } from "./network.ts";
import { actionFor, type Action } from "./shortcuts.ts";
import { fillSources, followAddress, refreshSources } from "./sources.ts";
import { mergeImport, type Contents, type Imported } from "./transfer.ts";
import type { Config, Incident, Line, PingRecord, Target } from "./types.ts";

/** A slow address alerts again only after this long. */
const SLOW_ALERT_EVERY_MS = 10 * 60_000;
/** Packet loss on one address alerts again only after this long. */
const LOSS_ALERT_EVERY_MS = 10 * 60_000;

let config: Config;
let language: Language;
/** Where files are kept on this computer. */
let place: LogPlace;
let version = "";
let expanded: string | null = null;
/** The pane being dragged to a new place. */
let dragged: string | null = null;
const panes = new Map<string, Pane>();
/** Cleared while failing: the user already knows, so do not alert again. */
const alreadyAlerted = new Set<string>();
const slowAlerted = new Map<string, number>();
const lossAlerted = new Map<string, number>();
const grid = $("grid");

const savedName = (address: string) => config.targets.find((s) => s.address === address)?.name ?? null;
const nameOf = (i: { address: string; name: string }) => savedName(i.address) ?? (i.name || i.address);
const live = new LiveView(panes, (address) => savedName(address) ?? address, openPing);
const network = new NetworkView($("network"), {
  saved: () => config.targets,
  save: saveFound,
  ping: (address) => {
    showNetwork(false);
    openPing(address);
  },
  close: () => showNetwork(false),
  notify: (title, tone) => toast({ title, tone }),
});
const history = new HistoryView(nameOf, showIncident, () => live.schedule(), (address) => spotlight(address));

const storageFailed = (error: unknown) => toast({ title: t("storageError", { error: String(error) }), tone: "bad" });

/** Global shortcuts another program already holds. */
function shortcutsTaken(keys: string[]) {
  if (keys.length) toast({ title: t("shortcutTaken", { keys: keys.join(", ") }), text: t("shortcutTakenText"), tone: "warn" });
}

function persist() {
  network.refreshSaved();
  config.open = [...panes.keys()];
  invoke<string[]>("save_config", { config }).then(shortcutsTaken, storageFailed);
}

// Saving each ping line to text files

const pingsFolder = () => config.settings.pingsFolder || place.defaultFolder;

function showLogState() {
  const folder = config.settings.savePings ? pingsFolder() : null;
  for (const pane of panes.values()) pane.setLog(folder);
}

function setSaving(on: boolean, folder = config.settings.pingsFolder) {
  config.settings.savePings = on;
  config.settings.pingsFolder = folder === place.defaultFolder ? "" : folder;
  persist();
  showLogState();
  if (on) toast({ title: t("logStartedToast"), text: pingsFolder(), tone: "good", action: { label: t("folderOpen"), run: () => showLog() } });
  else toast({ title: t("logStoppedToast"), tone: "good" });
}

const showLog = (address?: string) =>
  void invoke("show_log", { address: address ?? null }).catch((error) => toast({ title: t("logError", { error: String(error) }), tone: "bad" }));

const pickFolder = (start: string) => invoke<string | null>("pick_folder", { start });

/** The menu of the button that says whether a pane is saved to a file. */
function openLogMenu(address: string, button: HTMLElement) {
  const choose = () =>
    void pickFolder(pingsFolder()).then((folder) => folder !== null && setSaving(true, folder), storageFailed);
  popMenu(
    button,
    config.settings.savePings
      ? [
          { icon: icons.folder, text: t("logOpen"), run: () => showLog(address) },
          { icon: icons.copy, text: t("logCopy"), run: () => void copyPath(address) },
          { icon: icons.edit, text: t("logFolder"), run: choose },
          { icon: icons.close, text: t("logStop"), run: () => setSaving(false) },
        ]
      : [
          { icon: icons.report, text: t("logStart"), run: () => setSaving(true) },
          { icon: icons.folder, text: t("logStartIn"), run: choose },
        ],
  );
}

async function copyPath(address: string) {
  await navigator.clipboard.writeText(fileOf(pingsFolder(), address));
  toast({ title: t("logCopied"), tone: "good" });
}

/** When the alerts of an address come back, or null if they are on. 0 is "until turned on". */
function mutedUntil(address: string): number | null {
  const until = config.settings.muted[address];
  return until === undefined || (until !== 0 && until <= Date.now()) ? null : until;
}

const isMuted = (address: string) => mutedUntil(address) !== null;

function setMuted(address: string, until: number | null) {
  const name = savedName(address) ?? address;
  const muted = { ...config.settings.muted };
  if (until === null) delete muted[address];
  else muted[address] = until;
  config.settings.muted = muted;
  persist();
  panes.get(address)?.setMuted(until);
  toast({ title: t(until === null ? "unmutedToast" : "mutedToast", { name }), tone: "good" });
}

function openMute(address: string) {
  muteDialog(savedName(address) ?? address, mutedUntil(address), (until) => setMuted(address, until));
}

/** Turns alerts back on when their time is up. */
function expireMutes() {
  for (const [address, until] of Object.entries(config.settings.muted)) {
    if (until !== 0 && until <= Date.now()) setMuted(address, null);
  }
}

async function refreshRecords() {
  if (!$("history").hidden) history.setRecords(await invoke<PingRecord[]>("load_records"));
}

async function reloadHistory() {
  history.setIncidents(await invoke<Incident[]>("load_incidents"));
  renderBar();
  await refreshRecords();
}

// Panes

function startPing(address: string) {
  invoke("start_ping", { address, name: savedName(address) ?? "" }).catch((error) => {
    panes.get(address)?.setRunning(false);
    refresh();
    toast({ title: t("startError", { error: String(error) }), tone: "bad" });
  });
}

function setRunning(address: string, running: boolean) {
  const pane = panes.get(address);
  if (!pane || pane.running === running) return;
  pane.setRunning(running);
  if (running) startPing(address);
  else invoke("pause_ping", { address }).catch(storageFailed);
  refresh();
}

function createPane(address: string) {
  const pane = new Pane(address, {
    toggle: () => setRunning(address, !pane.running),
    close: () => closePane(address),
    expand: () => {
      expanded = expanded === address ? null : address;
      refresh();
    },
    save: () => editTarget({ address }),
    clear: () => {
      if (pane.state === "fail") alreadyAlerted.add(address);
      pane.clear();
      refresh();
      invoke("clear_ping", { address }).then(reloadHistory).catch(storageFailed);
    },
    keep: () => {
      pane.keep = !pane.keep;
      void invoke("set_keep", { address, keep: pane.keep });
      refresh();
    },
    trace: () => routeDialog(address, savedName(address) ?? address),
    detour: (on) => askDetour(address, on),
    mute: () => openMute(address),
    log: (button) => openLogMenu(address, button),
  });
  pane.setTextSize(textSizes[textSizeOf(config.settings.textSize)]);
  pane.setMuted(mutedUntil(address));
  pane.setSlow(config.settings.slowMs);
  pane.setLog(config.settings.savePings ? pingsFolder() : null);
  bindDrag(pane);
  panes.set(address, pane);
  startPing(address);
}

/** Shows, on every pane of a target, whether a route sends it through a router. */
async function showRouter(ip: string): Promise<string | null> {
  const router = await invoke<string | null>("detour_of", { ip }).catch(() => null);
  for (const pane of panes.values()) if (pane.targetIp === ip) pane.setRouter(router);
  return router;
}

/** How each answer of `detour_add` reads in the pane. */
const fixLines: Record<string, Key> = { done: "lineFixDone", nohelp: "lineFixNoHelp", denied: "lineFixDenied" };

/** Asks before sending a target through the router, or straight again. */
function askDetour(address: string, on: boolean) {
  const pane = panes.get(address);
  const ip = pane?.targetIp;
  if (!pane || !ip) return;
  const change = async () => {
    pane.setFixing(true);
    if (on) pane.say("lineFixing");
    const args = on ? { ip, port: splitPort(address).port, source: splitSource(address).source } : { ip };
    const result = await invoke<string>(on ? "detour_add" : "detour_remove", args).catch(() => "failed");
    pane.setFixing(false);
    const router = await showRouter(ip);
    // In the pane too: the notice at the bottom is easy to miss.
    if (on) pane.say(fixLines[result] ?? "lineFixFailed");
    if (result === "denied") toast({ title: t("fixRouteDenied"), text: t("fixRouteDeniedText"), tone: "warn" });
    else if (result === "nohelp") toast({ title: t("fixRouteNoHelp", { ip }), text: t("fixRouteNoHelpText"), tone: "warn" });
    else if (result !== "done") toast({ title: t("fixRouteFailed", { ip }), tone: "bad" });
    else if (on) toast({ title: t("fixRouteDone", { ip }), text: t("fixRouteDoneText", { router: router ?? "" }), tone: "good" });
    else toast({ title: t("unfixRouteDone", { ip }), tone: "good" });
  };
  if (on) confirmModal(t("fixRouteTitle", { ip }), t("fixRouteText", { ip }), t("fixRoute"), () => void change());
  else confirmModal(t("unfixRouteTitle", { ip }), t("unfixRouteText", { ip }), t("unfixRoute"), () => void change());
}

/** How long a pane stays outlined after the user picks something of it. */
const SPOTLIGHT_MS = 3500;
let spotlightTimer = 0;

/**
 * Scrolls to a pane and outlines it, and its saved address on the side, so
 * the user sees which ping a failure, a notice or a summary line is about.
 */
function spotlight(address: string) {
  const pane = panes.get(address);
  if (!pane) return;
  reveal(address);
  const item = [...document.querySelectorAll<HTMLElement>("#targets li[data-address]")].find(
    (li) => li.dataset.address === address,
  );
  for (const el of document.querySelectorAll(".spotlight")) el.classList.remove("spotlight");
  for (const el of [pane.el, item]) {
    if (!el) continue;
    void el.offsetWidth; // Restarts the animation when picked again.
    el.classList.add("spotlight");
  }
  item?.scrollIntoView({ block: "nearest" });
  clearTimeout(spotlightTimer);
  spotlightTimer = window.setTimeout(() => {
    for (const el of document.querySelectorAll(".spotlight")) el.classList.remove("spotlight");
  }, SPOTLIGHT_MS);
}

/** Opens an address, or brings its pane forward if it is already open. */
function openPing(address: string) {
  if (!panes.has(address)) {
    expanded = null;
    createPane(address);
    persist();
  }
  refresh();
  spotlight(address);
}

function reveal(address: string) {
  if (expanded !== null && expanded !== address) {
    expanded = null;
    refresh();
  }
  panes.get(address)?.el.scrollIntoView({ block: "nearest" });
}

function closePane(address: string) {
  invoke("close_ping", { address }).then(reloadHistory).catch(storageFailed);
  panes.get(address)?.destroy();
  panes.delete(address);
  alreadyAlerted.delete(address);
  slowAlerted.delete(address);
  lossAlerted.delete(address);
  if (expanded === address) expanded = null;
  persist();
  refresh();
}

/** Moves a pane before or after another. The order is saved. */
function movePane(from: string, to: string, after: boolean) {
  const order = [...panes.keys()].filter((a) => a !== from);
  order.splice(order.indexOf(to) + (after ? 1 : 0), 0, from);
  const entries = order.map((address) => [address, panes.get(address)!] as const);
  panes.clear();
  for (const [address, pane] of entries) panes.set(address, pane);
  persist();
  refresh();
}

function bindDrag(pane: Pane) {
  const unmark = () => pane.el.classList.remove("drop-before", "drop-after");
  const after = (event: DragEvent) => {
    const box = pane.el.getBoundingClientRect();
    return event.clientX > box.left + box.width / 2;
  };
  pane.handle.addEventListener("dragstart", (event) => {
    if (expanded !== null) return event.preventDefault();
    dragged = pane.address;
    event.dataTransfer!.effectAllowed = "move";
    event.dataTransfer!.setData("text/plain", pane.address);
    pane.el.classList.add("dragging");
  });
  pane.handle.addEventListener("dragend", () => {
    dragged = null;
    pane.el.classList.remove("dragging");
    for (const other of panes.values()) other.el.classList.remove("drop-before", "drop-after");
  });
  pane.el.addEventListener("dragover", (event) => {
    if (dragged === null || dragged === pane.address) return;
    event.preventDefault();
    const late = after(event);
    pane.el.classList.toggle("drop-after", late);
    pane.el.classList.toggle("drop-before", !late);
  });
  pane.el.addEventListener("dragleave", (event) => {
    if (!pane.el.contains(event.relatedTarget as Node)) unmark();
  });
  pane.el.addEventListener("drop", (event) => {
    event.preventDefault();
    unmark();
    if (dragged !== null && dragged !== pane.address) movePane(dragged, pane.address, after(event));
  });
}

function renderEmpty() {
  const suggest = (address: string, text: string) =>
    h("button", { class: "outlined", type: "button", click: () => openPing(address) }, text);
  const step = (n: number, key: Key) => h("li", {}, h("b", {}, String(n)), h("span", {}, t(key)));
  grid.style.gridTemplateColumns = grid.style.gridTemplateRows = "";
  grid.replaceChildren(
    h(
      "div",
      { class: "empty" },
      h("h1", {}, t("emptyTitle")),
      h("ol", { class: "steps" }, step(1, "step1"), step(2, "step2"), step(3, "step3")),
      h(
        "div",
        { class: "suggestions" },
        suggest("8.8.8.8", t("tryOne", { name: "Google DNS (8.8.8.8)" })),
        suggest("1.1.1.1", t("tryOne", { name: "Cloudflare (1.1.1.1)" })),
        suggest("google.com:443", t("tryPort")),
      ),
    ),
  );
}

function renderGrid() {
  if (panes.size === 0) return renderEmpty();
  grid.querySelector(".empty")?.remove();
  const { tracks, rows, spans } = layoutFor(panes.size, grid.clientWidth);
  grid.style.gridTemplateColumns = `repeat(${tracks}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${rows}, minmax(190px, 1fr))`;
  [...panes].forEach(([address, pane], i) => {
    // CSS order moves panes without moving their elements, which would lose
    // the scroll position of each terminal.
    pane.el.style.order = String(i);
    pane.el.style.gridColumn = `span ${spans[i]}`;
    pane.el.classList.toggle("expanded", expanded === address);
    pane.el.inert = expanded !== null && expanded !== address;
    if (!pane.el.isConnected) grid.append(pane.el);
  });
  grid.classList.toggle("has-expanded", expanded !== null);
}

// Saved addresses

function editTarget(draft: Partial<Target>) {
  targetDialog(draft, config.targets, (target) => {
    const index = config.targets.findIndex((s) => s.id === target.id);
    if (index < 0) config.targets.push(target);
    else config.targets[index] = target;
    // A new address starts pinging right away.
    if (index < 0 && !panes.has(target.address)) createPane(target.address);
    persist();
    refresh();
    history.render();
  });
}

function removeTarget(target: Target) {
  const { name, address } = target;
  confirmModal(t("removeTitle", { name }), t("removeText", { address }), t("remove"), () => {
    config.targets = config.targets.filter((s) => s.id !== target.id);
    persist();
    refresh();
    history.render();
  });
}

function openMany(targets: Target[]) {
  expanded = null;
  for (const { address } of targets) if (!panes.has(address)) createPane(address);
  persist();
  refresh();
}

function targetItem(target: Target) {
  const edit = iconButton("edit", () => editTarget(target));
  const remove = iconButton("remove", () => removeTarget(target));
  label(edit, "edit");
  label(remove, "remove");
  return h(
    "li",
    { "data-address": target.address },
    h(
      "button",
      { class: "target", click: () => openPing(target.address) },
      h("i", { class: "dot" }),
      h("strong", {}, target.name),
      h("span", {}, target.address),
    ),
    edit,
    remove,
  );
}

function groupSection(name: string, targets: Target[]) {
  const title = name || t("noGroup");
  const closed = config.settings.closedGroups.includes(name);
  const toggle = h(
    "button",
    {
      class: "group-toggle",
      type: "button",
      "aria-expanded": String(!closed),
      click: () => {
        const groups = new Set(config.settings.closedGroups);
        if (closed) groups.delete(name);
        else groups.add(name);
        config.settings.closedGroups = [...groups];
        persist();
        renderTargets();
      },
    },
    h("i", { class: "glyph" }, closed ? icons.right : icons.down),
    h("strong", {}, title),
    h("span", { class: "count" }, String(targets.length)),
  );
  toggle.title = t("toggleGroup", { group: title });
  const open = iconButton("play", () => openMany(targets));
  label(open, "openAll");
  open.title = t("openGroup", { group: title });
  open.setAttribute("aria-label", open.title);
  open.disabled = targets.every((s) => panes.has(s.address));
  return h(
    "section",
    { class: "group" },
    h("div", { class: "group-head" }, toggle, open),
    h("ul", { hidden: closed }, ...targets.map(targetItem)),
  );
}

function renderTargets() {
  const list = $("targets");
  const groups = Map.groupBy(config.targets, (s) => s.group.trim());
  const names = [...groups.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b, locale()));
  if (config.targets.length === 0) list.replaceChildren(h("p", { class: "hint" }, t("noSaved")));
  else if (names.length === 0) list.replaceChildren(h("ul", {}, ...config.targets.map(targetItem)));
  else {
    if (groups.has("")) names.push("");
    list.replaceChildren(...names.map((name) => groupSection(name, groups.get(name)!)));
  }
  $<HTMLButtonElement>("open-all").disabled = config.targets.every((s) => panes.has(s.address));
  renderDots();
}

function renderDots() {
  for (const item of document.querySelectorAll<HTMLElement>("#targets li[data-address]")) {
    item.dataset.state = panes.get(item.dataset.address!)?.state ?? "closed";
  }
  renderChips();
}

/** Counts of open pings by state, at the top. */
function renderChips() {
  const counts = new Map<PaneState, number>();
  for (const pane of panes.values()) counts.set(pane.state, (counts.get(pane.state) ?? 0) + 1);
  const chips: [PaneState, Key][] = [["ok", "chipOk"], ["slow", "chipSlow"], ["fail", "chipFail"], ["paused", "chipPaused"]];
  $("chips").replaceChildren(
    ...chips
      .filter(([state]) => (counts.get(state) ?? 0) > 0)
      .map(([state, key]) => h("span", { class: "chip", "data-state": state }, h("b", {}, String(counts.get(state))), t(key))),
  );
}

// Failures and slowness

function showIncident(incident: Incident) {
  const pane = panes.get(incident.address);
  if (pane) {
    spotlight(incident.address);
    if (pane.goTo(incident.startedAt)) return;
  }
  excerptDialog(incident, nameOf(incident), () => openPing(incident.address));
}

function onIncident(incident: Incident) {
  history.update(incident);
  renderBar();
  const { alertAfter, sound, notify } = config.settings;
  const threshold = Math.max(1, alertAfter);
  const down = incident.state === "active" && incident.lost === threshold;
  const up = incident.state === "recovered" && incident.lost >= threshold;
  if (!down && !up) return;
  if (down && alreadyAlerted.delete(incident.address)) return;
  if (isMuted(incident.address)) return;

  const title = t(down ? "toastDown" : "toastUp", { name: nameOf(incident) });
  const text = down
    ? t("toastAt", { time: dateTime(incident.startedAt), reason: reason(incident.kind) })
    : t("state_recovered", { time: duration(incident.endedAt! - incident.startedAt) });
  toast({
    title,
    text,
    tone: down ? "bad" : "good",
    action: { label: t("viewFailure"), run: () => showIncident(incident) },
  });
  if (down && sound) beep();
  if (notify && !document.hasFocus()) void notifySystem(title, text, down);
}

function onSlow(address: string, pane: Pane) {
  const now = Date.now();
  if (now - (slowAlerted.get(address) ?? 0) < SLOW_ALERT_EVERY_MS) return;
  slowAlerted.set(address, now);
  if (isMuted(address)) return;
  const title = t("toastSlow", { name: savedName(address) ?? address });
  const text = t("toastSlowText", {
    ms: replyTime(Math.round(pane.recentAverage ?? 0)),
    limit: replyTime(config.settings.slowMs),
  });
  toast({ title, text, tone: "warn", action: { label: t("openPing"), run: () => openPing(address) } });
  if (config.settings.notify && !document.hasFocus()) void notifySystem(title, text, false);
}

/** Warns about lost pings that are not a full outage. */
function checkLoss(address: string, pane: Pane) {
  const limit = config.settings.lossPercent;
  const loss = pane.recentLoss;
  if (limit <= 0 || !loss || loss.lost === 0 || pane.state === "fail") return;
  if ((loss.lost / loss.sent) * 100 < limit) return;
  const now = Date.now();
  if (now - (lossAlerted.get(address) ?? 0) < LOSS_ALERT_EVERY_MS) return;
  lossAlerted.set(address, now);
  if (isMuted(address)) return;
  const title = t("toastLoss", { name: savedName(address) ?? address });
  const text = t("toastLossText", { lost: loss.lost, sent: loss.sent, percent: percent(loss.lost, loss.sent), limit });
  toast({ title, text, tone: "warn", action: { label: t("openPing"), run: () => openPing(address) } });
  if (config.settings.notify && !document.hasFocus()) void notifySystem(title, text, false);
}

// Finding devices, and the mini window

/** Saves devices found on the network; addresses already saved are skipped. */
function saveFound(found: Target[], open: boolean) {
  const known = new Set(config.targets.map((s) => s.address));
  const targets = found.filter((target) => !known.has(target.address));
  if (targets.length === 0) return;
  config.targets.push(...targets);
  if (open) openMany(targets);
  else {
    persist();
    refresh();
  }
  history.render();
  toast({ title: t("scanSavedToast", { n: targets.length }), tone: "good" });
}

/** The network screen takes the place of the panes while it is open. */
function showNetwork(show: boolean) {
  document.body.classList.toggle("network-on", show);
  for (const [id, on] of [["go-network", show], ["go-pings", !show]] as const) {
    if (on) $(id).setAttribute("aria-current", "page");
    else $(id).removeAttribute("aria-current");
  }
  if (show) {
    void network.open();
  } else {
    network.close();
    renderGrid();
  }
}

function showMini(open: boolean) {
  $("toggle-mini").setAttribute("aria-pressed", String(open));
}

// Moving to another computer, and reports

function transferFailed(key: "exportError" | "importError", error: unknown) {
  const code = String(error);
  const known = code === "notPingGrid" || code === "newerFile" || code === "damagedFile";
  toast({ title: t(key, { error: known ? t(code) : code }), tone: "bad" });
}

async function exportData() {
  const records = await invoke<PingRecord[]>("load_records");
  const contents: Contents = {
    targets: config.targets.length,
    open: panes.size,
    settings: 1,
    records: records.length,
    incidents: history.incidentCount,
  };
  partsDialog("export", contents, (parts) => {
    invoke<boolean>("export_data", { parts, fileName: `pinggrid-${dayOf(Date.now())}.json` }).then(
      (done) => done && toast({ title: t("exported"), tone: "good" }),
      (error) => transferFailed("exportError", error),
    );
  });
}

async function importData() {
  try {
    const contents = await invoke<Contents | null>("pick_import");
    if (!contents) return;
    partsDialog("import", contents, async (parts) => {
      try {
        const merged = mergeImport(config, await invoke<Imported>("apply_import", { parts }));
        config = merged.config;
        for (const address of merged.open) if (!panes.has(address)) createPane(address);
        persist();
        applySettings();
        refresh();
        await reloadHistory();
        toast({ title: t("imported"), tone: "good" });
      } catch (error) {
        transferFailed("importError", error);
      }
    });
  } catch (error) {
    transferFailed("importError", error);
  }
}

/** Every line of the saved text files, as one table. Rust reads them. */
async function savePingsReport(period: Period) {
  const records = await invoke<PingRecord[]>("load_records");
  const names: Record<string, string> = {};
  for (const record of records) names[record.address] = nameOf(record);
  for (const address of panes.keys()) names[address] = savedName(address) ?? "";
  for (const target of config.targets) names[target.address] = target.name;
  const header: Key[] = ["colDate", "colTime", "colName", "colAddress", "statOwn", "colResult", "colMs", "colMessage"];
  const count = await invoke<number | null>("save_pings_report", {
    fileName: `pinggrid-${t("filePings")}-${dayOf(Date.now())}.csv`,
    from: firstDay(period),
    names,
    words: { header: header.map((key) => t(key)), separator: separator(), answered: t("resultAnswered"), failed: t("resultFailed") },
  });
  if (count === null) return;
  // Excel opens at most this many lines, one of them the header.
  const long = count >= 1_048_576;
  toast({
    title: t("reportSaved"),
    text: t(long ? "reportPingsLong" : "reportPingsCount", { n: count.toLocaleString(locale()) }),
    tone: long ? "warn" : "good",
  });
}

async function saveReport(kind: ReportKind, period: Period) {
  try {
    if (kind === "pings") return await savePingsReport(period);
    const content =
      kind === "days"
        ? daysReport(byDay(await invoke<PingRecord[]>("load_records")), nameOf, period)
        : failuresReport(history.incidentList, nameOf, period);
    const fileName = `pinggrid-${t(kind === "days" ? "fileDays" : "fileFailures")}-${dayOf(Date.now())}.csv`;
    if (await invoke<boolean>("save_report", { fileName, content })) toast({ title: t("reportSaved"), tone: "good" });
  } catch (error) {
    if (error === "noPings") {
      return toast({ title: t("noPings"), text: t("noPingsText"), tone: "warn", action: { label: t("settings"), run: openSettings } });
    }
    toast({ title: t("reportError", { error: String(error) }), tone: "bad" });
  }
}

function openData(action: DataAction) {
  if (action === "export") void exportData();
  else if (action === "import") void importData();
  else reportDialog((kind, period) => void saveReport(kind, period));
}

// Shell

const anyRunning = () => [...panes.values()].some((p) => p.running);

function toggleAll() {
  const running = !anyRunning();
  for (const address of panes.keys()) setRunning(address, running);
}

function renderBar() {
  const down = history.activeCount;
  const button = $("toggle-history");
  const summary = down > 0 ? t("summaryDown", { n: down }) : t("summary");
  button.querySelector(".label")!.textContent = summary;
  button.title = summary;
  button.setAttribute("aria-label", summary);
  const count = button.querySelector<HTMLElement>(".count")!;
  count.hidden = down === 0;
  count.textContent = String(down);
  button.classList.toggle("alarm", down > 0);
  const pause = $<HTMLButtonElement>("pause-all");
  const pausing = panes.size === 0 || anyRunning();
  const words = t(pausing ? "pauseAll" : "resumeAll");
  pause.querySelector(".label")!.textContent = words;
  pause.querySelector(".glyph")!.textContent = pausing ? icons.pause : icons.play;
  pause.title = `${words} (Ctrl+P)`;
  pause.setAttribute("aria-label", words);
  pause.disabled = panes.size === 0;
}

function refresh() {
  renderGrid();
  renderTargets();
  renderBar();
  for (const [address, pane] of panes) pane.relabel(savedName(address), expanded === address);
  live.schedule();
}

/** The words the notification area menu needs, in the chosen language. */
function sendTrayTexts() {
  const keys: Key[] = [
    "trayOpen", "trayPauseAll", "trayResumeAll", "trayMini", "traySettings", "trayQuit", "trayNone", "trayMore",
    "rowOk", "rowSlow", "rowFail", "rowPaused", "rowWaiting", "tipNone", "tipSummary", "durS", "durM", "durH",
  ];
  void invoke("set_tray_texts", { texts: Object.fromEntries(keys.map((key) => [key, template(key)])) });
}

function renderSide() {
  const hidden = config.settings.sideHidden;
  const button = $("toggle-side");
  const text = t(hidden ? "showSaved" : "hideSaved");
  document.body.classList.toggle("side-hidden", hidden);
  button.title = text;
  button.setAttribute("aria-label", text);
  button.setAttribute("aria-expanded", String(!hidden));
}

function toggleSide() {
  config.settings.sideHidden = !config.settings.sideHidden;
  renderSide();
  persist();
}

function applySettings() {
  const root = document.documentElement;
  const size = textSizes[textSizeOf(config.settings.textSize)];
  root.dataset.color = colorOf(config.settings.color);
  root.style.setProperty("--size", `${size}px`);
  root.style.setProperty("--row", `${rowHeight(size)}px`);
  for (const pane of panes.values()) {
    pane.setTextSize(size);
    pane.setSlow(config.settings.slowMs);
  }
  language = setLanguage(config.settings.language, navigator.language);
  document.documentElement.lang = locale();
  const each = (name: string, apply: (el: HTMLElement, text: string) => void) => {
    for (const el of document.querySelectorAll<HTMLElement>(`[data-${name}]`)) {
      apply(el, t(el.dataset[name] as Key));
    }
  };
  each("t", (el, text) => (el.textContent = text));
  each("title", (el, text) => {
    el.title = text;
    el.setAttribute("aria-label", text);
  });
  each("label", (el, text) => el.setAttribute("aria-label", text));
  each("placeholder", (el, text) => el.setAttribute("placeholder", text));
  for (const el of document.querySelectorAll<HTMLElement>("[data-tip-key]")) el.dataset.tip = t(el.dataset.tipKey as Key);
  renderSide();
  network.retranslate();
  translateEvents();
  sendTrayTexts();
  void invoke("set_log_texts", { texts: logTexts() });
  showLogState();
  showSources();
}

/** The list beside the address box: which address of this computer to leave from. */
function showSources() {
  const select = $<HTMLSelectElement>("quick-source");
  fillSources(select, select.value, t("sourceQuick"));
  select.classList.toggle("chosen", select.value !== "");
}

/** Cards come and go: a cable, the Wi-Fi, a VPN. */
async function updateSources() {
  if (!(await refreshSources())) return;
  // Changing an open list would close it.
  if (document.activeElement !== $("quick-source")) showSources();
  for (const [address, pane] of panes) pane.relabel(savedName(address), expanded === address);
}

function toggleHistory(show: boolean) {
  $("history").hidden = !show;
  $("toggle-history").setAttribute("aria-expanded", String(show));
  live.schedule();
  void refreshRecords();
}

/** Downloads the new version. The app closes at the end and the new one opens. */
async function installUpdate(onPercent: (percent: number) => void) {
  const stop = await listen<number>("update-progress", ({ payload }) => onPercent(payload));
  try {
    await invoke("update_install");
  } finally {
    stop();
  }
}

const OFFLINE_TRIES = 5;

/** Says how the update that reopened the app went. */
function updateEnded(from: string) {
  if (from !== version) return toast({ title: t("updateDone", { version }), tone: "good" });
  toast({ title: t("updateFailed"), tone: "bad", action: { label: t("settings"), run: openSettings } });
}

/**
 * Updates the app by itself when it opens. Without internet it tries again
 * for a few minutes, as Windows may still be connecting. A version that did
 * not install is left to the button, or every start would close the app.
 */
async function updateOnOpen(tries = OFFLINE_TRIES) {
  let latest: string;
  try {
    const found = await invoke<{ latest: string; newer: boolean; tried: boolean }>("update_check");
    if (!found.newer || found.tried) return;
    latest = found.latest;
  } catch (error) {
    if (error === "offline" && tries > 1) setTimeout(() => void updateOnOpen(tries - 1), 60_000);
    return;
  }
  // Something being typed would be lost.
  while (document.querySelector("dialog[open]")) await new Promise((resolve) => setTimeout(resolve, 1000));
  toast({ title: t("updateAuto", { version: latest }), text: t("updateAutoText"), tone: "warn" });
  try {
    await invoke("update_install");
  } catch (error) {
    if (error !== "offline") toast({ title: t(updateError(error)), tone: "bad", action: { label: t("settings"), run: openSettings } });
  }
}

function openSettings() {
  if (document.querySelector("dialog[open]")) return;
  settingsDialog(
    config.settings,
    language,
    (settings) => {
      config.settings = settings;
      persist();
      applySettings();
      refresh();
      history.render();
    },
    openData,
    { defaultFolder: place.defaultFolder, dataFolder: place.dataFolder, pick: pickFolder, open: () => showLog() },
    { version, check: () => invoke("update_check"), install: installUpdate },
  );
}

/** Acts on a shortcut from the list in shortcuts.ts. */
function runShortcut(action: Action, key: string) {
  const input = $<HTMLInputElement>("quick-input");
  switch (action) {
    case "side":
      return toggleSide();
    case "quick":
      input.focus();
      return input.select();
    case "add":
      return editTarget({});
    case "pauseAll":
      return panes.size > 0 && toggleAll();
    case "summary":
      return toggleHistory($("history").hidden !== false);
    case "timeline":
      toggleHistory(true);
      return history.showTab("timeline");
    case "scan":
      return showNetwork(!network.isOpen);
    case "mini":
      return void invoke("switch_mini");
    case "settings":
      return openSettings();
    case "pane": {
      const address = [...panes.keys()][Number(key) - 1];
      if (address === undefined) return;
      expanded = expanded === address ? null : address;
      return refresh();
    }
  }
}

function bindKeys() {
  document.addEventListener("keydown", (event) => {
    const key = event.key.toLowerCase();
    // Reloading would empty the panes while the pings go on behind them.
    if (key === "f5" || (event.ctrlKey && key === "r")) return event.preventDefault();
    if (document.querySelector("dialog[open]")) return;
    if (key === "escape" && network.escape()) return;
    if (key === "escape" && expanded !== null) {
      expanded = null;
      return refresh();
    }
    const action = actionFor(event);
    if (!action) return;
    event.preventDefault();
    runShortcut(action, key);
  });
}

function bindShell() {
  const input = $<HTMLInputElement>("quick-input");
  const source = $<HTMLSelectElement>("quick-source");
  $("quick").addEventListener("submit", (event) => {
    event.preventDefault();
    const typed = parseAddress(input.value);
    // A source written by hand wins over the list, which very narrow windows hide.
    const chosen = source.offsetParent === null ? null : source.value || null;
    const address = typed && (splitSource(typed).source ? typed : withSource(typed, chosen));
    if (!address) {
      input.setCustomValidity(t("invalidAddress"));
      input.reportValidity();
      return;
    }
    input.value = "";
    source.disabled = false;
    openPing(address);
  });
  followAddress(source, input);
  source.addEventListener("change", () => source.classList.toggle("chosen", source.value !== ""));
  source.addEventListener("blur", showSources);
  addEventListener("focus", () => void updateSources());
  setInterval(() => void updateSources(), 30_000);
  input.addEventListener("input", () => input.setCustomValidity(""));

  $("toggle-side").addEventListener("click", toggleSide);
  bindKeys();
  $("go-pings").addEventListener("click", () => showNetwork(false));
  $("go-network").addEventListener("click", () => showNetwork(true));
  installTips();
  $("toggle-mini").addEventListener("click", () => void invoke("switch_mini"));
  $("add").addEventListener("click", () => editTarget({}));
  $("open-all").addEventListener("click", () => openMany(config.targets));
  $("pause-all").addEventListener("click", toggleAll);
  $("toggle-history").addEventListener("click", () => toggleHistory($("history").hidden !== false));
  $("close-history").addEventListener("click", () => toggleHistory(false));
  $("report").addEventListener("click", () => openData("report"));
  $("clear-history").addEventListener("click", () =>
    confirmModal(t("clearHistoryTitle"), t("clearHistoryText"), t("clearHistory"), () => {
      invoke("clear_history").then(reloadHistory).catch(storageFailed);
    }),
  );
  $("open-settings").addEventListener("click", openSettings);

  new ResizeObserver(renderGrid).observe(grid);
  // Panes hold still while their text is selected; catch up afterwards.
  document.addEventListener("selectionchange", () => {
    if (getSelection()?.isCollapsed) for (const pane of panes.values()) pane.schedule();
  });
  setInterval(() => void refreshRecords(), 5000);
  setInterval(() => {
    expireMutes();
    history.tick();
    live.schedule();
    for (const pane of panes.values()) if (pane.state === "fail") pane.schedule();
  }, 1000);
}

async function main() {
  setupEvents();
  [config, place, version] = await Promise.all([invoke<Config>("load_config"), loadPlace(), invoke<string>("app_version"), refreshSources()]);
  applySettings();
  await reloadHistory();
  bindShell();

  await Promise.all([
    listen<{ address: string; ip: string }>("resolved", ({ payload }) => {
      panes.get(payload.address)?.resolved(payload.ip);
      void showRouter(payload.ip);
    }),
    listen<{ address: string; ip: string }>("local", ({ payload }) => {
      panes.get(payload.address)?.leavesFrom(payload.ip);
    }),
    listen<string>("log-error", ({ payload }) =>
      toast({ title: t("logError", { error: payload }), text: pingsFolder(), tone: "bad", action: { label: t("settings"), run: openSettings } }),
    ),
    listen<{ address: string; line: Line }>("line", ({ payload }) => {
      const pane = panes.get(payload.address);
      // A line can still be on its way when the pane is paused.
      if (!pane?.running) return;
      if (payload.line.kind === "ok") alreadyAlerted.delete(payload.address);
      const before = pane.state;
      pane.push(payload.line);
      live.schedule();
      const after = pane.state;
      if (after !== before) {
        renderDots();
        if (after === "slow") onSlow(payload.address, pane);
      }
      if (payload.line.kind !== "ok") checkLoss(payload.address, pane);
    }),
    listen<Incident>("incident", ({ payload }) => onIncident(payload)),
    listen<string>("storage-error", ({ payload }) => storageFailed(payload)),
    listen<{ action: string; address?: string }>("tray", ({ payload }) => {
      if (payload.action === "toggle") toggleAll();
      else if (payload.action === "settings") openSettings();
      else if (payload.action === "focus" && payload.address) openPing(payload.address);
    }),
    listen<boolean>("mini", ({ payload }) => showMini(payload)),
    listen("window-hidden", () => {
      if (config.settings.trayHintShown) return;
      config.settings.trayHintShown = true;
      persist();
      void notifySystem(t("trayHintTitle"), t("trayHintText"), false);
    }),
  ]);

  const from = await invoke<string | null>("updated_from");
  // An update closes the app by itself, so what was open always comes back.
  if (config.settings.reopen || from) for (const address of config.open) if (!panes.has(address)) createPane(address);
  refresh();
  showMini(await invoke<boolean>("mini_open"));
  shortcutsTaken(await invoke<string[]>("shortcut_errors"));
  if (from) updateEnded(from);
  else void updateOnOpen();
}

void main();
