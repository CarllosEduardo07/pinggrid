import assert from "node:assert/strict";
import { test } from "node:test";
import { hostOf, isWeb, parseRange, rangeAround, splitPort } from "../src/address.ts";
import { lineText } from "../src/format.ts";
import { setLanguage } from "../src/i18n.ts";
import { actionFor, globalMiniChoices, globalShowChoices, shortcuts } from "../src/shortcuts.ts";
import { dayBounds, timelineDays, timelineRows } from "../src/timeline.ts";
import type { Incident, Line, PingRecord } from "../src/types.ts";

test("finds the computer behind web addresses", () => {
  assert.equal(isWeb("https://site.com"), true);
  assert.equal(isWeb("site.com:443"), false);
  assert.equal(hostOf("https://site.com:8443/a?b=1"), "site.com");
  assert.equal(hostOf("https://[::1]/"), "::1");
  assert.equal(hostOf("server:3389"), "server");
  assert.deepEqual(splitPort("https://site.com:8443/x"), { host: "site.com", port: null });
});

test("prints what a website answered", () => {
  setLanguage("pt", "");
  const line = (kind: Line["kind"], status?: number): Line => ({ ts: 0, kind, from: "1.2.3.4", ms: 87, ttl: null, status });
  const site = "https://site.com/health";
  assert.equal(lineText(line("ok", 200), site, "full"), "site.com respondeu 200: tempo=87ms");
  assert.equal(lineText(line("ok", 301), site, "short"), "Respondeu 301: tempo=87ms");
  assert.equal(lineText(line("ok", 200), site, "brief"), "200 tempo=87ms");
  assert.equal(lineText(line("http", 503), site, "full"), "O site respondeu com erro 503.");
  assert.equal(lineText(line("http", 404), site, "tiny"), "Erro 404");
  // A failure says why, without pretending an address answered.
  assert.equal(lineText(line("timeout"), site, "full"), "Esgotado o tempo limite do pedido.");
  assert.equal(lineText(line("tls"), site, "full"), "Falha na conexão segura (certificado).");
});

test("reads ranges to scan", () => {
  const range = (text: string) => {
    const found = parseRange(text);
    return Array.isArray(found) ? [found.length, found[0], found.at(-1)] : found;
  };
  assert.deepEqual(range("192.168.0.1-254"), [254, "192.168.0.1", "192.168.0.254"]);
  assert.deepEqual(range(" 10.0.0.10 - 10.0.0.50 "), [41, "10.0.0.10", "10.0.0.50"]);
  assert.deepEqual(range("192.168.1.77/24"), [254, "192.168.1.1", "192.168.1.254"]);
  assert.deepEqual(range("10.0.0.0/30"), [2, "10.0.0.1", "10.0.0.2"]);
  assert.deepEqual(range("10.0.0.1/32"), [1, "10.0.0.1", "10.0.0.1"]);
  assert.deepEqual(range("10.0.0.255-10.0.1.2"), [4, "10.0.0.255", "10.0.1.2"]);
  assert.deepEqual(range("10.0.0.9"), [1, "10.0.0.9", "10.0.0.9"]);
  assert.equal(range("10.0.0.0/16"), "big");
  assert.equal(range("10.0.0.50-10"), null);
  assert.equal(range("10.0.0.1-300"), null);
  assert.equal(range("server-1"), null);
  assert.equal(range("10.0.0/24"), null);
  assert.equal(rangeAround("192.168.15.37"), "192.168.15.1-254");
});

test("draws a day from runs and failures", () => {
  const { from: start } = dayBounds("2026-12-20");
  const at = (h: number, m = 0) => start + (h * 60 + m) * 60_000;
  const run = (address: string, from: number, to: number): PingRecord => ({
    id: `${address}${from}`, run: "r", address, name: "", day: "2026-12-20", startedAt: from, endedAt: to,
    activeMs: to - from, downMs: 0, sent: 0, lost: 0, failures: 0, rttSum: 0, rttMin: null, rttMax: null,
  });
  const failure = (address: string, from: number, to: number | null): Incident => ({
    id: `f${from}`, address, name: "", startedAt: from, endedAt: to, lost: 1, kind: "timeout",
    state: to === null ? "active" : "recovered", excerpt: [],
  });
  const rows = timelineRows(
    [run("b", at(8), at(12)), run("b", at(11), at(14)), run("a", at(23), at(24, 30))],
    [failure("b", at(9), at(9, 30)), failure("b", at(13, 30), null), failure("c", at(1), at(2))],
    "2026-12-20",
    (i) => ({ a: "Alfa", b: "Beta", c: "Gama" })[i.address]!,
    at(13, 45),
  );
  assert.deepEqual(rows.map((r) => r.name), ["Alfa", "Beta", "Gama"]);
  const beta = rows[1];
  // Overlapping runs join; a failure still going ends now.
  assert.deepEqual(beta.watched, [{ from: at(8), to: at(14) }]);
  assert.equal(beta.downMs, 45 * 60_000);
  // Runs past midnight stop at the end of the day.
  assert.equal(rows[0].watchedMs, 60 * 60_000);
  // A failure with no run still counts as watched.
  assert.equal(rows[2].watchedMs, rows[2].downMs);
  assert.deepEqual(timelineDays([run("a", at(1), at(2))], [failure("c", at(1) - 86_400_000, null)]), ["2026-12-20", "2026-12-19"]);
});

test("knows every shortcut it lists", () => {
  const press = (key: string, extra = {}) => actionFor({ ctrlKey: true, altKey: false, shiftKey: false, key, ...extra });
  assert.equal(press("b"), "side");
  assert.equal(press("B"), "side");
  assert.equal(press(","), "settings");
  assert.equal(press("3"), "pane");
  assert.equal(press("b", { shiftKey: true }), null);
  assert.equal(actionFor({ ctrlKey: false, altKey: false, shiftKey: false, key: "b" }), null);
  for (const s of shortcuts.filter((s) => s.action && s.action !== "pane")) {
    assert.equal(press(s.keys.split("+")[1]), s.action, s.keys);
  }
  // The app tests the same list in Rust (lib.rs).
  assert.equal([...globalShowChoices, ...globalMiniChoices].length, 6);
  assert.ok([...globalShowChoices, ...globalMiniChoices].every((keys) => !keys.startsWith("Ctrl+Shift")));
});
