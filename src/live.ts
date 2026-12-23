import { $, h } from "./dom.ts";
import { percent, replyTime } from "./format.ts";
import { t, type Key } from "./i18n.ts";
import type { Pane } from "./pane.ts";

/** Figures of every open ping together, updated as replies arrive. */
export class LiveView {
  private list = $("live-list");
  private cards = new Map<string, { el: HTMLElement; name: HTMLElement; now: HTMLElement; facts: HTMLElement }>();
  private scheduled = false;
  private panes: Map<string, Pane>;
  private nameOf: (address: string) => string;
  private onPick: (address: string) => void;

  constructor(panes: Map<string, Pane>, nameOf: (address: string) => string, onPick: (address: string) => void) {
    this.panes = panes;
    this.nameOf = nameOf;
    this.onPick = onPick;
  }

  schedule() {
    if (this.scheduled || this.list.offsetParent === null) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      this.render();
    });
  }

  private render() {
    const addresses = [...this.panes.keys()];
    const shown = [...this.cards.keys()];
    if (addresses.length === 0 || addresses.join() !== shown.join()) {
      this.cards = new Map(addresses.map((address) => [address, this.card(address)]));
      this.list.replaceChildren(
        ...(addresses.length ? [...this.cards.values()].map((c) => c.el) : [h("p", { class: "hint" }, t("noLive"))]),
      );
    }
    for (const [address, pane] of this.panes) this.fill(address, pane);
  }

  private card(address: string) {
    const [name, now, facts] = [h("strong"), h("b"), h("dl")];
    const el = h("button", { class: "live", click: () => this.onPick(address) }, name, now, facts);
    return { el, name, now, facts };
  }

  private fill(address: string, pane: Pane) {
    const { el, name, now, facts } = this.cards.get(address)!;
    const { sent, lost, failures, min, avg, max } = pane.figures;
    const ms = (value: number | null) => (value === null ? "-" : replyTime(Math.round(value)));
    const pairs: [Key, string, boolean?][] = [
      ["statSent", String(sent)],
      ["statLost", `${lost} (${percent(lost, sent)})`, lost > 0],
      ["tabFailures", String(failures), failures > 0],
      ["statMin", ms(min)],
      ["statAvg", ms(avg)],
      ["statMax", ms(max)],
    ];
    el.dataset.state = pane.state;
    name.textContent = this.nameOf(address);
    now.textContent = pane.status();
    facts.replaceChildren(
      ...pairs.map(([key, value, bad]) =>
        h("div", {}, h("dt", {}, t(key)), h("dd", { class: bad ? "bad" : "" }, value)),
      ),
    );
  }
}
