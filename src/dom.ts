import { t, type Key } from "./i18n.ts";

type Props = Record<string, string | number | boolean | EventListener | undefined>;

/** Creates an element. Children are always added as text, never as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (typeof value === "function") el.addEventListener(name, value);
    else if (value === true) el.setAttribute(name, "");
    else if (value !== false && value !== undefined) el.setAttribute(name, String(value));
  }
  el.append(...children);
  return el;
}

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** Segoe Fluent Icons code points. Segoe MDL2 Assets on Windows 10 shares them. */
export const icons = {
  play: "\uE768",
  pause: "\uE769",
  close: "\uE711",
  expand: "\uE740",
  shrink: "\uE73F",
  edit: "\uE70F",
  remove: "\uE74D",
  save: "\uE734",
  up: "\uE70E",
  down: "\uE70D",
  clear: "\uE75C",
  keep: "\uE74E",
  route: "\uF003",
  folder: "\uE8B7",
  right: "\uE76C",
  add: "\uE710",
  report: "\uE8A5",
  copy: "\uE8C8",
  refresh: "\uE72C",
  bell: "\uEA8F",
  bellOff: "\uE7ED",
  scan: "\uE701",
  mini: "\uEE49",
  keyboard: "\uE765",
  guide: "\uE82D",
  clock: "\uE823",
  more: "\uE712",
};

export function iconButton(icon: keyof typeof icons, onClick: () => void): HTMLButtonElement {
  return h("button", { class: "icon", type: "button", click: onClick }, icons[icon]);
}

export function label(el: HTMLElement, key: Key) {
  el.title = t(key);
  el.setAttribute("aria-label", t(key));
}

export interface MenuItem {
  icon: string;
  text: string;
  run: () => void;
}

/** A small menu under a button. Clicking outside or Esc closes it. */
export function popMenu(anchor: HTMLElement, items: MenuItem[]) {
  const menu = h(
    "div",
    { class: "pop-menu", popover: "auto", role: "menu" },
    ...items.map(({ icon, text, run }) =>
      h(
        "button",
        {
          type: "button",
          role: "menuitem",
          click: () => {
            menu.hidePopover();
            run();
          },
        },
        h("i", { class: "glyph" }, icon),
        text,
      ),
    ),
  );
  menu.addEventListener("toggle", (event) => {
    if ((event as ToggleEvent).newState === "closed") menu.remove();
  });
  document.body.append(menu);
  menu.showPopover();
  const box = anchor.getBoundingClientRect();
  const width = menu.offsetWidth;
  menu.style.left = `${Math.max(8, Math.min(box.right - width, innerWidth - width - 8))}px`;
  menu.style.top = `${Math.min(box.bottom + 4, innerHeight - menu.offsetHeight - 8)}px`;
  menu.querySelector("button")?.focus();
}

/** Opens a modal that removes itself on close. */
export function modal(title: string, content: HTMLElement): HTMLDialogElement {
  const dialog = h("dialog", { "aria-label": title, tabindex: -1 }, h("h2", {}, title), content);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  // Start on the dialog, not its first button, unless something asks for focus.
  if (!dialog.querySelector("[autofocus]")) dialog.focus();
  return dialog;
}

/** Asks before doing something. Each line of `text` becomes a paragraph. */
export function confirmModal(title: string, text: string, action: string, onConfirm: () => void) {
  const dialog = modal(
    title,
    h(
      "div",
      { class: "ask" },
      ...text.split("\n").map((line) => h("p", {}, line)),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "quiet", autofocus: true, click: () => dialog.close() }, t("cancel")),
        h(
          "button",
          {
            class: "danger",
            click: () => {
              dialog.close();
              onConfirm();
            },
          },
          action,
        ),
      ),
    ),
  );
}

/**
 * Explains a control in a small box on hover or keyboard focus, quicker and
 * clearer than a native title. Takes the place of `title` on that element.
 */
export function tip<T extends HTMLElement>(el: T, text: string): T {
  el.dataset.tip = text;
  el.removeAttribute("title");
  if (!el.hasAttribute("aria-label") && !el.textContent?.trim()) el.setAttribute("aria-label", text);
  return el;
}

/** A small "?" that explains the thing next to it. */
export function help(text: string, name: string): HTMLElement {
  const mark = h("button", { type: "button", class: "help-mark", "aria-label": `${name}: ${text}` }, "\uE9CE");
  mark.dataset.tip = text;
  // Shown on click too, for touch screens and for anyone unsure to hover.
  mark.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    showTip(mark);
  });
  return mark;
}

let tipBox: HTMLElement | null = null;
let tipOwner: Element | null = null;
let tipTimer = 0;

function showTip(owner: HTMLElement) {
  if (!tipBox) return;
  clearTimeout(tipTimer);
  tipOwner = owner;
  tipBox.textContent = owner.dataset.tip ?? "";
  if (!tipBox.matches(":popover-open")) tipBox.showPopover();
  const box = owner.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = tipBox;
  const below = box.bottom + 8 + height <= innerHeight - 8;
  tipBox.style.left = `${Math.max(8, Math.min(box.left + box.width / 2 - width / 2, innerWidth - width - 8))}px`;
  tipBox.style.top = `${below ? box.bottom + 8 : Math.max(8, box.top - height - 8)}px`;
}

function hideTip() {
  clearTimeout(tipTimer);
  tipOwner = null;
  if (tipBox?.matches(":popover-open")) tipBox.hidePopover();
}

/** Starts the explanations. Called once. */
export function installTips() {
  tipBox = h("div", { class: "tip", role: "tooltip", popover: "manual" });
  document.body.append(tipBox);
  document.addEventListener("pointerover", (event) => {
    const owner = (event.target as Element).closest?.<HTMLElement>("[data-tip]") ?? null;
    if (owner === tipOwner) return;
    hideTip();
    if (!owner) return;
    tipOwner = owner;
    tipTimer = window.setTimeout(() => showTip(owner), 350);
  });
  document.addEventListener("focusin", (event) => {
    const owner = (event.target as Element).closest?.<HTMLElement>("[data-tip]");
    if (owner?.matches(":focus-visible")) showTip(owner);
    else hideTip();
  });
  document.addEventListener("focusout", hideTip);
  document.addEventListener("pointerdown", (event) => {
    if (!(event.target as Element).closest?.(".help-mark")) hideTip();
  });
  document.addEventListener("keydown", (event) => event.key === "Escape" && hideTip(), true);
  document.addEventListener("scroll", hideTip, true);
}
