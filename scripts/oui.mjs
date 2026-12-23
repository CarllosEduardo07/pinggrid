// Builds src-tauri/data/oui.txt, the table of network card makers the scanner
// shows next to each MAC address, from the public IEEE list (MA-L blocks).
//
//   node scripts/oui.mjs              downloads https://standards-oui.ieee.org/oui/oui.txt
//   node scripts/oui.mjs <oui.txt>    uses a copy already downloaded
//
// Output: one line per maker, "Name\tPREFIX PREFIX ...", sorted by name, so a
// maker with many blocks is written once.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");
const out = join(root, "src-tauri", "data", "oui.txt");

const source = process.argv[2]
  ? readFileSync(process.argv[2], "utf8")
  : await (await fetch("https://standards-oui.ieee.org/oui/oui.txt")).text();

// Legal endings that only make the column wider.
const endings = [
  /[,.\s]+(co\.?,?\s*ltd\.?|company\s+limited|co\.?\s*limited|corporation|corp\.?|incorporated|inc\.?|limited|ltd\.?|l\.?l\.?c\.?|gmbh(\s*&\s*co\.?\s*kg)?|s\.?a\.?(\s*de\s*c\.?v\.?)?|s\.?p\.?a\.?|s\.?r\.?l\.?|a\.?g\.?|b\.?v\.?|n\.?v\.?|oy|ab|as|a\/s|pty|pte|plc|kk|k\.k\.|co\.?)$/i,
];

function tidy(name) {
  let text = name.replace(/\s+/g, " ").trim();
  for (let again = true; again; ) {
    again = false;
    for (const ending of endings) {
      const next = text.replace(ending, "").trim();
      if (next !== text && next.length >= 2) {
        text = next;
        again = true;
      }
    }
  }
  text = text.replace(/[,.\s]+$/, "");
  // "HUAWEI TECHNOLOGIES" reads better as "Huawei Technologies"; short
  // capitals such as "TP-LINK", "HP" or "LG" stay.
  return text.replace(/\b[A-Z]{5,}\b/g, (word) => word[0] + word.slice(1).toLowerCase());
}

const makers = new Map();
for (const line of source.split(/\r?\n/)) {
  const match = /^([0-9A-F]{6})\s+\(base 16\)\s+(.+)$/.exec(line.trim());
  if (!match) continue;
  const name = tidy(match[2]);
  if (!name || /^private$/i.test(name)) continue;
  if (!makers.has(name)) makers.set(name, []);
  makers.get(name).push(match[1]);
}
const lines = [...makers]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([name, prefixes]) => `${name}\t${prefixes.sort().join(" ")}`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, lines.join("\n") + "\n");
console.log(`${lines.length} makers, ${[...makers.values()].flat().length} prefixes -> ${out}`);
