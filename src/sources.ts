import { invoke } from "@tauri-apps/api/core";
import { isWeb } from "./address.ts";
import { h } from "./dom.ts";
import { t } from "./i18n.ts";
import { otherRangeOf, type Network } from "./netmodel.ts";

/** This computer's connected networks, the one with internet first. */
let networks: Network[] = [];

export async function refreshSources(): Promise<boolean> {
  const found = await invoke<Network[]>("net_networks").catch(() => networks);
  const changed = JSON.stringify(found) !== JSON.stringify(networks);
  networks = found;
  return changed;
}

function nameOf(network: Network): string {
  const card = network.kind === "vpn" ? "netCardVpn" : network.kind === "virtual" ? "netCardVirtual" : null;
  return card ? `${network.name} (${t(card)})` : network.name;
}

/** The card an address of this computer belongs to, such as "Wi-Fi". */
export function cardOf(ip: string | null): string | null {
  const network = networks.find((n) => n.ip === ip);
  return network ? nameOf(network) : null;
}

/** Whether a ping leaves from one range of a card to reach another range of the same card. */
export const crossesRanges = (source: string, target: string) => otherRangeOf(networks, source, target) !== null;

/** Fills a list with "automatic", in the given words, and this computer's addresses, keeping the choice. */
export function fillSources(select: HTMLSelectElement, chosen: string, automatic = t("sourceAuto")) {
  const options = [
    h("option", { value: "" }, automatic),
    ...networks.map((n) => h("option", { value: n.ip }, `${n.ip} · ${nameOf(n)}`)),
  ];
  // A card that is unplugged now keeps its place, so saving does not lose it.
  if (chosen && !networks.some((n) => n.ip === chosen)) {
    options.push(h("option", { value: chosen }, `${chosen} · ${t("sourceMissing")}`));
  }
  select.replaceChildren(...options);
  select.value = chosen;
}

/** Links to websites always leave by the route Windows picks. */
export function followAddress(select: HTMLSelectElement, input: HTMLInputElement) {
  const update = () => {
    select.disabled = isWeb(input.value.trim().toLowerCase());
  };
  input.addEventListener("input", update);
  update();
}
