import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { h } from "./dom.ts";
import { locale, setLanguage, t } from "./i18n.ts";
import type { Config } from "./types.ts";

/** One line, as the app's tray code works it out every second. */
interface Row {
  address: string;
  name: string;
  state: "ok" | "slow" | "fail" | "paused" | "wait";
  value: string;
}

const list = document.getElementById("rows")!;
let height = 0;
let last = "";

/** The window is as tall as its lines. */
function fit() {
  const wanted = Math.ceil(document.body.scrollHeight);
  if (wanted === height) return;
  height = wanted;
  void invoke("fit_mini", { height });
}

function render(rows: Row[]) {
  const key = JSON.stringify(rows);
  if (key === last) return;
  last = key;
  if (rows.length === 0) list.replaceChildren(h("li", { class: "empty" }, t("miniEmpty")));
  else {
    list.replaceChildren(
      ...rows.map((row) => {
        const item = h(
          "li",
          { "data-state": row.state, title: row.address },
          h("i"),
          h("span", { class: "name" }, row.name),
          h("b", {}, row.state === "paused" ? t("paused") : row.state === "wait" ? "…" : row.value),
        );
        item.addEventListener("click", () => void invoke("show_main", { address: row.address }));
        return item;
      }),
    );
  }
  fit();
}

async function main() {
  const config = await invoke<Config>("load_config");
  setLanguage(config.settings.language, navigator.language);
  document.documentElement.lang = locale();
  const open = document.getElementById("open")!;
  const close = document.getElementById("close")!;
  open.title = t("miniOpen");
  close.title = t("miniClose");
  open.setAttribute("aria-label", open.title);
  close.setAttribute("aria-label", close.title);
  open.addEventListener("click", () => void invoke("show_main", { address: null }));
  close.addEventListener("click", () => void invoke("switch_mini"));
  render([]);
  await listen<Row[]>("mini-rows", ({ payload }) => render(payload));
}

void main();
