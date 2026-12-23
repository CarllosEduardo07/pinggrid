import { parseAddress, splitSource, withSource } from "./address.ts";
import { colors, colorOf, textSizeOf, textSizes, type TextSize } from "./appearance.ts";
import { h, icons, modal } from "./dom.ts";
import { clock, dateTime, incidentStatus, lineText, lostText, replyTime } from "./format.ts";
import { guide } from "./guide.ts";
import { t, type Key } from "./i18n.ts";
import { periods, type Period, type ReportKind } from "./report.ts";
import { globalMiniChoices, globalShowChoices, shortcuts } from "./shortcuts.ts";
import { fillSources, followAddress } from "./sources.ts";
import { partNames, type Contents, type Parts } from "./transfer.ts";
import type { Incident, Settings, Target } from "./types.ts";

function field(key: Key, control: HTMLElement, help?: Key) {
  return h(
    "label",
    { class: "field" },
    h("span", {}, t(key)),
    control,
    ...(help ? [h("small", { class: "help" }, t(help))] : []),
  );
}

function actions(dialog: () => HTMLDialogElement, confirm: HTMLButtonElement) {
  return h(
    "div",
    { class: "actions" },
    h("button", { class: "quiet", type: "button", click: () => dialog().close() }, t("cancel")),
    confirm,
  );
}

export function targetDialog(
  draft: Partial<Target>,
  saved: Target[],
  onSave: (target: Target) => void,
) {
  const name = h("input", { value: draft.name ?? "", placeholder: t("namePlaceholder"), maxlength: 60, autocomplete: "off" });
  const parts = splitSource(draft.address ?? "");
  const address = h("input", {
    value: parts.base,
    placeholder: "192.168.0.1",
    autocomplete: "off",
    spellcheck: "false",
    "aria-describedby": "target-error",
  });
  const source = h("select");
  fillSources(source, parts.source ?? "");
  followAddress(source, address);
  const groups = [...new Set(saved.map((s) => s.group).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const group = h("input", {
    value: draft.group ?? "",
    placeholder: t("groupPlaceholder"),
    maxlength: 40,
    autocomplete: "off",
    list: "group-names",
  });
  const error = h("p", { class: "error", id: "target-error", role: "alert" });
  const fail = (message: string) => {
    error.textContent = message;
    address.focus();
  };
  const submit = (event: Event) => {
    event.preventDefault();
    const typed = parseAddress(address.value);
    if (!typed) return fail(t("invalidAddress"));
    const host = splitSource(typed).source ? typed : withSource(typed, source.value || null);
    const twin = saved.find((s) => s.address === host && s.id !== draft.id);
    if (twin) return fail(t("duplicateAddress", { name: twin.name }));
    dialog.close();
    onSave({
      id: draft.id ?? crypto.randomUUID(),
      name: name.value.trim() || host,
      address: host,
      group: group.value.trim(),
    });
  };
  const form = h(
    "form",
    { submit },
    field("name", name),
    field("address", address, "addressHelp"),
    field("sourceLabel", source, "sourceHelp"),
    field("group", group, "groupHelp"),
    h("datalist", { id: "group-names" }, ...groups.map((g) => h("option", { value: g }))),
    error,
    actions(() => dialog, h("button", { class: "primary" }, t("save"))),
  );
  const dialog = modal(t(draft.id ? "editAddress" : "addAddress"), form);
  name.focus();
}

function select(options: [string, string][], value: string) {
  // Keep a value edited by hand in the file instead of silently changing it.
  const all = options.some(([v]) => v === value) ? options : [...options, [value, value] as [string, string]];
  const el = h("select", {}, ...all.map(([v, text]) => h("option", { value: v }, text)));
  el.value = value;
  return el;
}

const seconds = (values: number[]) => values.map((ms): [string, string] => [String(ms), `${ms / 1000} s`]);

function check(key: Key, checked: boolean, help?: Key) {
  const box = h("input", { type: "checkbox", checked });
  const text = h("span", {}, t(key), ...(help ? [h("small", { class: "help" }, t(help))] : []));
  return { box, row: h("label", { class: "check" }, box, text) };
}

function colorField(selected: string) {
  const choices = colors.map((color) => {
    const radio = h("input", { type: "radio", name: "color", value: color, checked: color === selected });
    const sample = h("span", { class: "swatch", "data-color": color }, "12ms");
    return h("label", { class: "color" }, radio, sample, t(`color_${color}`));
  });
  return h("fieldset", {}, h("legend", {}, t("color")), h("div", { class: "colors" }, ...choices));
}

/** A dialog body with a list of sections on the left. */
function tabbed(sections: [Key, HTMLElement[]][]) {
  const panels = sections.map(([key, children]) =>
    h("section", { class: "panel", role: "tabpanel", "aria-label": t(key) }, ...children),
  );
  const tabs = sections.map(([key], i) => {
    const tab = h("button", { type: "button", role: "tab", click: () => show(i) }, t(key));
    return tab;
  });
  const show = (index: number) => {
    panels.forEach((panel, i) => (panel.hidden = i !== index));
    tabs.forEach((tab, i) => tab.setAttribute("aria-selected", String(i === index)));
  };
  show(0);
  return h("div", { class: "tabbed" }, h("nav", { role: "tablist" }, ...tabs), h("div", { class: "panels" }, ...panels));
}

/** Lets the user pick parts of the app. Parts with nothing in them are off. */
export function partsDialog(
  kind: "export" | "import",
  contents: Contents,
  onConfirm: (parts: Parts) => void,
) {
  const boxes = partNames
    .filter((part) => contents[part] !== null)
    .map((part) => {
      const count = contents[part]!;
      const box = h("input", { type: "checkbox", checked: count > 0, disabled: count === 0, change: () => update() });
      const text = part === "settings" ? t("part_settings") : `${t(`part_${part}`)} (${count})`;
      return { part, box, row: h("label", { class: "check" }, box, h("span", {}, text)) };
    });
  const confirm = h("button", { class: "primary" }, t(kind));
  const update = () => {
    confirm.disabled = !boxes.some(({ box }) => box.checked);
  };
  const submit = (event: Event) => {
    event.preventDefault();
    dialog.close();
    const parts: Parts = { targets: false, open: false, settings: false, records: false, incidents: false };
    for (const { part, box } of boxes) parts[part] = box.checked;
    onConfirm(parts);
  };
  const form = h(
    "form",
    { submit },
    h("p", { class: "lead" }, t(`${kind}Text`)),
    ...boxes.map(({ row }) => row),
    actions(() => dialog, confirm),
  );
  update();
  const dialog = modal(t(`${kind}Title`), form);
}

export function reportDialog(onConfirm: (kind: ReportKind, period: Period) => void) {
  const radio = (kind: ReportKind, key: Key) =>
    h(
      "label",
      { class: "check" },
      h("input", { type: "radio", name: "kind", value: kind, checked: kind === "days" }),
      h("span", {}, t(key)),
    );
  const period = select(periods.map((p) => [p, t(`period_${p}`)]), "week");
  const submit = (event: Event) => {
    event.preventDefault();
    dialog.close();
    onConfirm(String(new FormData(form).get("kind")) as ReportKind, period.value as Period);
  };
  const form = h(
    "form",
    { submit },
    h("p", { class: "lead" }, t("reportText")),
    h("fieldset", {}, h("legend", {}, t("reportKind")), radio("days", "reportDays"), radio("failures", "reportFailures"), radio("pings", "reportPings")),
    field("reportPeriod", period),
    actions(() => dialog, h("button", { class: "primary" }, t("reportSave"))),
  );
  const dialog = modal(t("reportTitle"), form);
}

/** What the settings need to show and change where pings are saved. */
export interface FolderTools {
  defaultFolder: string;
  /** Where the days, the failures and the settings are kept. */
  dataFolder: string;
  pick(start: string): Promise<string | null>;
  open(): void;
}

/** The choice of a folder for the text files. An empty value is the default one. */
function folderField(current: string, tools: FolderTools) {
  let value = current;
  const path = h("output", { class: "folder-path" });
  const open = h("button", { class: "quiet", type: "button", click: () => tools.open() }, t("folderOpen"));
  const reset = h("button", { class: "quiet", type: "button", click: () => set("") }, t("folderDefault"));
  const choose = h("button", {
    class: "outlined",
    type: "button",
    click: () => void tools.pick(value || tools.defaultFolder).then((picked) => picked && set(picked)),
  }, t("folderChoose"));
  const set = (folder: string) => {
    value = folder === tools.defaultFolder ? "" : folder;
    path.textContent = value || tools.defaultFolder;
    reset.hidden = value === "";
    // Opens what is saved, so it waits for a new choice to be saved first.
    open.hidden = value !== current;
  };
  set(current);
  const row = h(
    "div",
    { class: "field folder" },
    h("span", {}, t("pingsFolder")),
    path,
    h("div", { class: "folder-tools" }, choose, open, reset),
    h("small", { class: "help" }, t("pingsFolderHelp")),
  );
  return { row, get value() { return value; } };
}

/** What the settings need to update the app. */
export interface UpdateTools {
  version: string;
  check(): Promise<{ latest: string; newer: boolean }>;
  /** Ends with the app closing. Only comes back when it fails. */
  install(onPercent: (percent: number) => void): Promise<void>;
}

/** The errors the update can give, as in update.rs. */
const updateErrors: Record<string, Key> = {
  offline: "updateOffline",
  missing: "updateMissing",
  busy: "updateBusy",
  damaged: "updateDamaged",
  readonly: "updateReadonly",
};

export const updateError = (error: unknown): Key => updateErrors[String(error)] ?? "updateFailed";

/** One button: looks for a new version, then installs it. */
function updateField(tools: UpdateTools) {
  const status = h("p", { class: "update-status", role: "status" });
  let found = false;
  const button = h("button", { class: "primary", type: "button", click: () => void press() }, t("updateCheck"));
  const press = async () => {
    button.disabled = true;
    try {
      if (found) {
        status.textContent = t("updateDownloading", { n: 0 });
        await tools.install((n) => (status.textContent = n < 100 ? t("updateDownloading", { n }) : t("updateOpening")));
        return;
      }
      status.textContent = t("updateChecking");
      const { latest, newer } = await tools.check();
      found = newer;
      status.textContent = newer ? t("updateFound", { version: latest }) : t("updateNone");
      if (newer) button.textContent = t("updateInstall", { version: latest });
    } catch (error) {
      status.textContent = t(updateError(error));
    }
    button.disabled = false;
  };
  return [
    h("p", { class: "update-version" }, t("updateVersion"), " ", h("strong", {}, tools.version)),
    h("p", { class: "lead" }, t("updateLead")),
    button,
    status,
  ];
}

export type DataAction = "export" | "import" | "report";

export function settingsDialog(
  settings: Settings,
  language: string,
  onSave: (settings: Settings) => void,
  onData: (action: DataAction) => void,
  tools: FolderTools,
  updates: UpdateTools,
) {
  const lang = select([["pt", "Português"], ["en", "English"]], language);
  const textSize = select(
    (Object.keys(textSizes) as TextSize[]).map((size) => [size, t(`size_${size}`)]),
    textSizeOf(settings.textSize),
  );
  const interval = select(seconds([500, 1000, 2000, 5000, 10000, 30000, 60000]), String(settings.intervalMs));
  const timeout = select(seconds([1000, 2000, 4000, 10000]), String(settings.timeoutMs));
  const alertAfter = select(
    [1, 2, 3, 5, 10].map((n) => [String(n), n === 1 ? t("alertOne") : t("alertMany", { n })]),
    String(settings.alertAfter),
  );
  const slow = select(
    [0, 100, 150, 200, 300, 500, 1000].map((ms) => [String(ms), ms === 0 ? t("slowOff") : t("slowAbove", { ms: replyTime(ms) })]),
    String(settings.slowMs),
  );
  const loss = select(
    [0, 2, 5, 10, 20, 30].map((n) => [String(n), n === 0 ? t("lossOff") : t("lossAbove", { n })]),
    String(settings.lossPercent),
  );
  const off: [string, string] = ["", t("shortcutOff")];
  const globalShow = select([...globalShowChoices.map((k): [string, string] => [k, k]), off], settings.globalShow);
  const globalMini = select([...globalMiniChoices.map((k): [string, string] => [k, k]), off], settings.globalMini);
  const sound = check("sound", settings.sound);
  const notify = check("notify", settings.notify);
  const reopen = check("reopen", settings.reopen);
  const startup = check("startWithWindows", settings.startWithWindows, "startWithWindowsHelp");
  const tray = check("closeToTray", settings.closeToTray, "closeToTrayHelp");
  const awake = check("keepAwake", settings.keepAwake, "keepAwakeHelp");
  const savePings = check("savePings", settings.savePings, "savePingsHelp");
  const folder = folderField(settings.pingsFolder, tools);
  const submit = (event: Event) => {
    event.preventDefault();
    dialog.close();
    onSave({
      ...settings,
      language: lang.value,
      color: String(new FormData(form).get("color")),
      textSize: textSize.value,
      intervalMs: Number(interval.value),
      timeoutMs: Number(timeout.value),
      alertAfter: Number(alertAfter.value),
      slowMs: Number(slow.value),
      lossPercent: Number(loss.value),
      globalShow: globalShow.value,
      globalMini: globalMini.value,
      sound: sound.box.checked,
      notify: notify.box.checked,
      reopen: reopen.box.checked,
      startWithWindows: startup.box.checked,
      closeToTray: tray.box.checked,
      keepAwake: awake.box.checked,
      savePings: savePings.box.checked,
      pingsFolder: folder.value,
    });
  };
  const data = (action: DataAction, key: Key, icon: string) =>
    h(
      "button",
      {
        class: "tile",
        type: "button",
        click: () => {
          dialog.close();
          onData(action);
        },
      },
      h("i", { class: "glyph" }, icon),
      t(key),
    );
  const form = h(
    "form",
    { submit, class: "settings" },
    tabbed([
      ["tabGeneral", [
        field("language", lang),
        field("interval", interval, "intervalHelp"),
        field("timeout", timeout, "timeoutHelp"),
        reopen.row,
      ]],
      ["tabSave", [
        savePings.row,
        folder.row,
        h("div", { class: "always-saved" }, h("strong", {}, t("alwaysSaved")), h("p", {}, t("alwaysSavedText")), h("output", { class: "folder-path" }, tools.dataFolder)),
      ]],
      ["tabAlerts", [
        field("alertAfter", alertAfter, "alertAfterHelp"),
        field("slowMs", slow, "slowHelp"),
        field("lossPercent", loss, "lossHelp"),
        sound.row,
        notify.row,
      ]],
      ["tabLook", [colorField(colorOf(settings.color)), field("textSize", textSize)]],
      ["tabWindows", [startup.row, tray.row, awake.row]],
      ["tabShortcuts", [
        h("p", { class: "lead" }, t("globalHelp")),
        field("globalShow", globalShow),
        field("globalMini", globalMini),
        h("h3", { class: "sub-title" }, t("insideShortcuts")),
        shortcutTable(),
      ]],
      ["tabGuide", [h("p", { class: "lead" }, t("guideLead")), ...guideSections()]],
      ["tabData", [
        h("p", { class: "lead" }, t("dataHelp")),
        h(
          "div",
          { class: "tiles" },
          data("export", "export", "\uE898"),
          data("import", "import", "\uE896"),
          data("report", "report", "\uE8A5"),
        ),
      ]],
      ["tabUpdate", updateField(updates)],
    ]),
    actions(() => dialog, h("button", { class: "primary" }, t("save"))),
  );
  const dialog = modal(t("settings"), form);
}

function shortcutTable() {
  const keys = (text: string) => text.split("+").flatMap((part, i) => [...(i ? ["+"] : []), h("kbd", {}, part)]);
  return h(
    "table",
    { class: "keys" },
    h(
      "tbody",
      {},
      ...shortcuts.map(({ keys: text, gesture, what }) =>
        h("tr", {}, h("th", {}, ...(gesture ? [h("kbd", {}, t(gesture))] : keys(text))), h("td", {}, t(what))),
      ),
    ),
  );
}

function guideSections() {
  return guide().map(([title, features]) =>
    h(
      "section",
      { class: "guide" },
      h("h3", {}, title),
      h("dl", {}, ...features.flatMap(([name, how]) => [h("dt", {}, name), h("dd", {}, how)])),
    ),
  );
}

/** Times offered to silence an address, in minutes. */
const MUTE_FOR = [30, 60, 120, 240];

/**
 * Turns the alerts of one address off for a while, during maintenance.
 * `onPick` gets the end time, 0 for "until turned back on", or null to turn
 * them on again.
 */
export function muteDialog(name: string, mutedUntil: number | null, onPick: (until: number | null) => void) {
  const pick = (until: number | null) => {
    dialog.close();
    onPick(until);
  };
  const option = (text: string, until: () => number) =>
    h("button", { class: "outlined", type: "button", click: () => pick(until()) }, text);
  const tomorrow = () => {
    const date = new Date();
    date.setDate(date.getDate() + 1);
    return date.setHours(8, 0, 0, 0);
  };
  const choices = [
    ...MUTE_FOR.map((minutes) =>
      option(minutes < 60 ? t("muteMinutes", { n: minutes }) : t("muteHours", { n: minutes / 60 }), () => Date.now() + minutes * 60_000),
    ),
    option(t("muteTomorrow"), tomorrow),
    option(t("muteForever"), () => 0),
  ];
  const state =
    mutedUntil === null
      ? t("muteNow")
      : mutedUntil === 0
        ? t("mutedForever")
        : t("mutedTill", { time: dateTime(mutedUntil) });
  const dialog = modal(
    t("muteTitle", { name }),
    h(
      "div",
      { class: "mute" },
      h("p", { class: "lead" }, h("i", { class: "glyph" }, mutedUntil === null ? icons.bell : icons.bellOff), state),
      h("p", { class: "hint" }, t("muteHelp")),
      h("div", { class: "mute-choices" }, ...choices),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "quiet", type: "button", click: () => dialog.close() }, t("cancel")),
        ...(mutedUntil === null ? [] : [h("button", { class: "primary", type: "button", click: () => pick(null) }, t("unmute"))]),
      ),
    ),
  );
}

export function excerptDialog(incident: Incident, name: string, onOpen: () => void) {
  const rows = incident.excerpt.map((line) =>
    h(
      "div",
      { class: `row${line.kind === "ok" ? "" : " failed"}${line.ts === incident.startedAt ? " marked" : ""}` },
      h("time", {}, clock(line.ts)),
      ` ${lineText(line, incident.address, "full")}`,
    ),
  );
  const shownFailures = incident.excerpt.filter((l) => l.ts >= incident.startedAt && l.kind !== "ok").length;
  const hidden = incident.lost - shownFailures;
  if (hidden > 0) {
    const recovered = incident.state === "recovered" ? 1 : 0;
    rows.splice(rows.length - recovered, 0, h("div", { class: "row note" }, t("excerptGap", { n: hidden })));
  }
  const dialog = modal(
    t("excerptTitle", { name }),
    h(
      "div",
      { class: "excerpt" },
      h("p", {}, h("b", {}, dateTime(incident.startedAt))),
      h("p", {}, `${incidentStatus(incident)}, ${lostText(incident.lost)}`),
      h("div", { class: "term", tabindex: 0 }, ...rows),
      h("p", { class: "hint" }, t("excerptText")),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "quiet", click: () => dialog.close() }, t("close")),
        h(
          "button",
          {
            class: "primary",
            click: () => {
              dialog.close();
              onOpen();
            },
          },
          t("openPing"),
        ),
      ),
    ),
  );
}
