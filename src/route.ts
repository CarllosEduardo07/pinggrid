import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { hostOf } from "./address.ts";
import { h, modal } from "./dom.ts";
import { reason, replyTime } from "./format.ts";
import { t } from "./i18n.ts";
import type { Kind } from "./types.ts";

interface Hop {
  hop: number;
  from: string | null;
  times: (number | null)[];
  reached: boolean;
}

interface End {
  reached: boolean;
  hops: number;
  kind: Kind | null;
  cancelled: boolean;
}

const MAX_HOPS = 30;

/** Shows the routers between this computer and an address, as they answer. */
export function routeDialog(address: string, name: string) {
  const host = hostOf(address);
  const status = h("p", { class: "route-status", role: "status" });
  const body = h("tbody");
  const table = h(
    "table",
    { class: "route" },
    h("thead", {}, h("tr", {}, h("th", {}, t("routeHop")), h("th", {}, t("routeRouter")), h("th", {}, t("routeTimes")))),
    body,
  );
  const again = h("button", { class: "quiet", type: "button", click: () => void start() }, t("routeAgain"));
  let id = 0;
  let last: Hop | null = null;
  const stops: UnlistenFn[] = [];

  const setStatus = (text: string, tone = "") => {
    status.textContent = text;
    status.className = `route-status ${tone}`;
  };

  /** The router cell of each hop, and the DNS names found so far. */
  const cells = new Map<number, HTMLElement>();
  const names = new Map<number, string>();
  const showName = (hop: number, ip: string) => {
    const name = names.get(hop);
    cells.get(hop)?.replaceChildren(
      ...(name ? [h("span", { class: "host" }, name), h("span", { class: "ip" }, ip)] : [ip]),
    );
  };
  const addName = (hop: number, name: string) => {
    names.set(hop, name);
    const ip = cells.get(hop)?.dataset.ip;
    if (ip) showName(hop, ip);
  };
  const described = (hop: Hop) => (names.has(hop.hop) ? `${names.get(hop.hop)} (${hop.from})` : hop.from ?? "");

  const addHop = (hop: Hop) => {
    last = hop.from ? hop : last;
    const times = hop.times.map((ms) => h("span", { class: ms === null ? "lost" : "" }, ms === null ? "*" : replyTime(ms)));
    const router = h("td", { class: "router" }, hop.from ?? t("routeSilent"));
    cells.set(hop.hop, router);
    if (hop.from) {
      router.dataset.ip = hop.from;
      showName(hop.hop, hop.from);
    }
    const row = h(
      "tr",
      { class: hop.from ? (hop.reached ? "reached" : "") : "silent" },
      h("td", {}, String(hop.hop)),
      router,
      h("td", { class: "times" }, ...times),
    );
    body.append(row);
    row.scrollIntoView({ block: "nearest" });
    setStatus(t("routeLooking", { name: host, hop: hop.hop + 1, max: MAX_HOPS }));
  };

  const finish = (end: End) => {
    again.disabled = false;
    if (end.cancelled) return;
    if (end.reached) setStatus(t("routeReached", { name: host, hops: end.hops }), "good");
    else if (end.kind === "dns") setStatus(reason("dns"), "bad");
    else if (last) setStatus(t("routeStopped", { hop: last.hop, ip: described(last) }), "bad");
    else setStatus(t("routeNothing"), "bad");
  };

  /** Events can beat the trace's number back from Rust; they wait here. */
  let starting = false;
  const early: { id: number; run: () => void }[] = [];
  const receive = (eventId: number, run: () => void) => {
    if (eventId === id) run();
    else if (starting) early.push({ id: eventId, run });
  };

  async function start() {
    again.disabled = true;
    last = null;
    cells.clear();
    names.clear();
    body.replaceChildren();
    setStatus(t("routeLooking", { name: host, hop: 1, max: MAX_HOPS }));
    starting = true;
    id = await invoke<number>("start_trace", { address });
    starting = false;
    for (const event of early.splice(0)) if (event.id === id) event.run();
  }

  const dialog = modal(
    t("routeTitle", { name }),
    h(
      "div",
      { class: "route-box" },
      h("p", { class: "lead" }, t("routeIntro")),
      status,
      h("div", { class: "route-scroll" }, table),
      h(
        "div",
        { class: "actions" },
        again,
        h("button", { class: "primary", type: "button", click: () => dialog.close() }, t("close")),
      ),
    ),
  );
  dialog.addEventListener("close", () => {
    void invoke("stop_trace");
    for (const stop of stops) stop();
  });

  void Promise.all([
    listen<{ id: number; hop: Hop }>("trace-hop", ({ payload }) => receive(payload.id, () => addHop(payload.hop))),
    listen<{ id: number; end: End }>("trace-end", ({ payload }) => receive(payload.id, () => finish(payload.end))),
    listen<{ id: number; hop: number; name: string }>("trace-name", ({ payload }) =>
      receive(payload.id, () => addName(payload.hop, payload.name)),
    ),
  ]).then((unlisten) => {
    stops.push(...unlisten);
    if (!dialog.open) for (const stop of stops) stop();
    else void start();
  });
}
