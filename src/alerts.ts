import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { $, h } from "./dom.ts";
import { clock } from "./format.ts";
import { t } from "./i18n.ts";

const KEEP = 50;
const FRESH_MS = 10_000;

let audio: AudioContext | null = null;
let lastBeep = 0;

/** Two falling tones. Several hosts failing together beep once. */
export function beep() {
  const now = Date.now();
  if (now - lastBeep < 2_000) return;
  lastBeep = now;
  audio ??= new AudioContext();
  void audio.resume();
  [660, 440].forEach((frequency, i) => {
    const start = audio!.currentTime + i * 0.18;
    const gain = audio!.createGain();
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.2, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.17);
    gain.connect(audio!.destination);
    const tone = audio!.createOscillator();
    tone.frequency.value = frequency;
    tone.connect(gain);
    tone.start(start);
    tone.stop(start + 0.18);
  });
}

export async function notifySystem(title: string, body: string, urgent: boolean) {
  try {
    if (urgent) await getCurrentWindow().requestUserAttention(UserAttentionType.Critical);
    if ((await isPermissionGranted()) || (await requestPermission()) === "granted") {
      sendNotification({ title, body });
    }
  } catch (error) {
    // The pane, the toast and the history already show the failure.
    console.error("notification failed", error);
  }
}

export interface Toast {
  title: string;
  text?: string;
  tone: "bad" | "good" | "warn";
  action?: { label: string; run: () => void };
}

/*
 * Notices live in a bar under the panes instead of floating over them. The
 * bar shows the latest one; the list above it keeps the last KEEP.
 */

interface Notice extends Toast {
  at: number;
}

const notices: Notice[] = [];
let unread = 0;
let fade = 0;

function parts({ title, text, tone, action, at }: Notice, close: () => void): HTMLElement[] {
  const out: HTMLElement[] = [
    h("span", { class: `event-dot ${tone}` }),
    h("time", {}, clock(at)),
    h("span", { class: "event-text" }, h("strong", {}, title), text ? h("span", {}, text) : ""),
  ];
  if (action) {
    const run = () => {
      close();
      action.run();
    };
    out.push(h("button", { class: "quiet event-action", type: "button", click: run }, action.label));
  }
  return out;
}

const listOpen = () => !$("event-list").hidden;

function renderLatest() {
  const box = $("event-latest");
  const latest = notices[0];
  box.classList.remove("old");
  if (!latest) {
    box.replaceChildren(h("span", { class: "event-idle" }, t("eventsIdle")));
    return;
  }
  box.replaceChildren(...parts(latest, () => {}));
  clearTimeout(fade);
  fade = window.setTimeout(() => box.classList.add("old"), FRESH_MS);
}

function renderCount() {
  const count = $("event-count");
  count.hidden = unread === 0;
  count.textContent = unread > 99 ? "99+" : String(unread);
  $("events").classList.toggle("unread-bad", notices.slice(0, unread).some((n) => n.tone === "bad"));
}

function renderList() {
  const items = notices.map((notice) => h("li", {}, ...parts(notice, () => showList(false))));
  $("event-items").replaceChildren(...(items.length ? items : [h("li", { class: "event-idle" }, t("eventsEmpty"))]));
}

function showList(open: boolean) {
  $("event-list").hidden = !open;
  $("event-toggle").setAttribute("aria-expanded", String(open));
  if (open) {
    unread = 0;
    renderList();
    renderCount();
  }
}

export function toast(notice: Toast) {
  notices.unshift({ ...notice, at: Date.now() });
  if (notices.length > KEEP) notices.length = KEEP;
  if (listOpen()) renderList();
  else unread++;
  renderLatest();
  renderCount();
}

/** Wires the bar once at start. */
export function setupEvents() {
  renderLatest();
  $("event-toggle").addEventListener("click", () => showList(!listOpen()));
  $("event-clear").addEventListener("click", () => {
    notices.length = 0;
    unread = 0;
    renderList();
    renderLatest();
    renderCount();
  });
  document.addEventListener("pointerdown", (event) => {
    if (listOpen() && !$("events").contains(event.target as Node)) showList(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && listOpen()) showList(false);
  });
}

/** Repaints texts after a language change. */
export function translateEvents() {
  if (!notices.length) renderLatest();
  if (listOpen()) renderList();
}
