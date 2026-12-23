import assert from "node:assert/strict";
import { test } from "node:test";
import { hostOf, parseAddress, splitPort, splitSource, withSource } from "../src/address.ts";
import { fileOf, folderName, logTexts } from "../src/pinglog.ts";
import { date, duration, lineText, percent } from "../src/format.ts";
import { setLanguage } from "../src/i18n.ts";
import { layoutFor } from "../src/layout.ts";
import { byDay, dayOf, dayToTime } from "../src/records.ts";
import { clockDuration, daysReport, failuresReport, firstDay } from "../src/report.ts";
import { mergeImport } from "../src/transfer.ts";
import type { Config, Incident, Line, PingRecord } from "../src/types.ts";

test("reads addresses the way people type them", () => {
  const cases: [string, string | null][] = [
    ["8.8.8.8", "8.8.8.8"],
    ["  ping 192.168.0.1 -t ", "192.168.0.1"],
    ["ping -t 192.168.0.1", "192.168.0.1"],
    ["https://Google.com/search?q=1", "https://google.com/search?q=1"],
    ["http://10.0.0.5:8080/", "http://10.0.0.5:8080"],
    ["HTTPS://user@Intranet/Status", "https://intranet/Status"],
    ["https://[::1]:8443/", "https://[::1]:8443"],
    ["https://bad host/", null],
    ["ftp://files.local:21/pub", "files.local"],
    ["servidor-01", "servidor-01"],
    ["pc-t", "pc-t"],
    ["fe80::1%12", "fe80::1%12"],
    ["::1", "::1"],
    ["192.168.1", null],
    ["192.168.0.256", null],
    ["10.0.0.1:80", "10.0.0.1:80"],
    ["Server-01:3389", "server-01:3389"],
    ["[::1]:443", "[::1]:443"],
    ["10.0.0.1:70000", null],
    ["10.0.0.1:0", null],
    ["two words", null],
    ["a..b", null],
    ["ping", "ping"],
    ["", null],
  ];
  for (const [text, expected] of cases) assert.equal(parseAddress(text), expected, text);
});

test("lays panes out in full rows", () => {
  const shape = (n: number, width = 2000) => {
    const { tracks, rows, spans } = layoutFor(n, width);
    const perRow: number[] = [];
    let used = 0;
    for (const span of spans) {
      if (used === 0) perRow.push(0);
      perRow[perRow.length - 1]++;
      used = (used + span) % tracks;
    }
    assert.equal(used, 0, `${n} panes leave a hole`);
    assert.equal(perRow.length, rows);
    return perRow;
  };
  assert.deepEqual(shape(1), [1]);
  assert.deepEqual(shape(2), [2]);
  assert.deepEqual(shape(3), [3]);
  assert.deepEqual(shape(4), [2, 2]);
  assert.deepEqual(shape(5), [3, 2]);
  assert.deepEqual(shape(6), [3, 3]);
  assert.deepEqual(shape(12), [4, 4, 4]);
  assert.deepEqual(shape(3, 600), [2, 1]);
  assert.deepEqual(shape(2, 100), [1, 1]);
  for (let n = 1; n < 40; n++) shape(n);
});

test("prints the same lines as ping.exe", () => {
  const ok: Line = { ts: 0, kind: "ok", from: "8.8.8.8", ms: 12, ttl: 117 };
  setLanguage("pt", "");
  assert.equal(lineText(ok, "8.8.8.8", "full"), "Resposta de 8.8.8.8: bytes=32 tempo=12ms TTL=117");
  assert.equal(lineText({ ...ok, ms: 0 }, "8.8.8.8", "short"), "Resposta: tempo<1ms TTL=117");
  assert.equal(lineText(ok, "8.8.8.8", "brief"), "tempo=12ms TTL=117");
  assert.equal(lineText(ok, "8.8.8.8", "tiny"), "12ms");
  setLanguage("", "en-GB");
  assert.equal(lineText(ok, "8.8.8.8", "full"), "Reply from 8.8.8.8: bytes=32 time=12ms TTL=117");
  assert.equal(
    lineText({ ...ok, kind: "host", from: "10.0.0.2" }, "10.0.0.9", "full"),
    "Reply from 10.0.0.2: Destination host unreachable.",
  );
  assert.equal(lineText({ ...ok, kind: "timeout", from: null }, "10.0.0.9", "full"), "Request timed out.");
});

test("joins the runs of an address on each day", () => {
  const run = (over: Partial<PingRecord>): PingRecord => ({
    id: "", run: "", address: "10.0.0.1", name: "Server", day: "2026-12-20", startedAt: 0, endedAt: 1,
    activeMs: 1000, downMs: 0, sent: 10, lost: 0, failures: 0, rttSum: 100, rttMin: 5, rttMax: 20, ...over,
  });
  const days = byDay([
    run({ day: "2026-12-19", sent: 4, lost: 4, failures: 1, rttSum: 0, rttMin: null, rttMax: null }),
    run({}),
    run({ sent: 30, lost: 10, failures: 2, downMs: 500, rttSum: 800, rttMin: 2, rttMax: 90, endedAt: 9 }),
    run({ address: "10.0.0.2" }),
  ]);
  assert.deepEqual(days.map((d) => d.key), ["2026-12-20/10.0.0.1", "2026-12-20/10.0.0.2", "2026-12-19/10.0.0.1"]);
  const { activeMs, downMs, sent, lost, failures, avg, min, max } = days[0];
  assert.deepEqual([activeMs, downMs, sent, lost, failures, avg, min, max], [2000, 500, 40, 10, 2, 30, 2, 90]);
  assert.deepEqual([days[2].avg, days[2].min, days[2].max], [null, null, null]);
  assert.equal(dayOf(dayToTime("2026-03-01")), "2026-03-01");
});

test("imports without overwriting saved addresses", () => {
  const settings = { color: "black" } as Config["settings"];
  const config: Config = { targets: [{ id: "1", name: "Mine", address: "10.0.0.1", group: "" }], open: [], settings };
  const merged = mergeImport(config, {
    targets: [
      { id: "1", name: "Theirs", address: "10.0.0.1", group: "" },
      { id: "1", name: " ", address: "Server-02", group: " Lojas " },
      { id: "2", name: "Bad", address: "not an address", group: "" },
    ],
    open: ["8.8.8.8", "8.8.8.8", "??"],
    settings: null,
  });
  assert.deepEqual(merged.config.targets.map((s) => [s.name, s.address]), [["Mine", "10.0.0.1"], ["server-02", "server-02"]]);
  assert.notEqual(merged.config.targets[1].id, "1");
  assert.equal(merged.config.targets[1].group, "Lojas");
  assert.deepEqual(merged.open, ["8.8.8.8"]);
  assert.equal(merged.config.settings, settings);
});

test("formats dates and losses", () => {
  const ts = new Date(2026, 0, 5, 12).getTime();
  setLanguage("pt", "");
  assert.equal(date(ts), "05/01/2026");
  setLanguage("en", "");
  assert.equal(date(ts), "Jan 5, 2026");
  assert.deepEqual([percent(0, 0), percent(1, 1000), percent(999, 1000), percent(5, 5)], ["0%", "<1%", "99%", "100%"]);
});

test("formats durations", () => {
  assert.deepEqual([900, 65_000, 3_900_000].map(duration), ["1 s", "1 min 05 s", "1 h 05 min"]);
});

test("splits ports and prints port tests", () => {
  assert.deepEqual(splitPort("10.0.0.1:443"), { host: "10.0.0.1", port: 443 });
  assert.deepEqual(splitPort("[::1]:80"), { host: "::1", port: 80 });
  assert.deepEqual(splitPort("fe80::1"), { host: "fe80::1", port: null });
  const ok: Line = { ts: 0, kind: "ok", from: "10.0.0.1", ms: 12, ttl: null };
  setLanguage("pt", "");
  assert.equal(lineText(ok, "10.0.0.1:443", "full"), "Porta 443 aberta em 10.0.0.1: tempo=12ms");
  assert.equal(lineText(ok, "10.0.0.1:443", "short"), "Porta aberta: tempo=12ms");
  assert.equal(lineText({ ...ok, kind: "refused" }, "10.0.0.1:443", "brief"), "Porta fechada");
});

test("writes reports that spreadsheets read", () => {
  const now = new Date(2026, 11, 20, 15).getTime();
  assert.equal(firstDay("today", now), "2026-12-20");
  assert.equal(firstDay("week", now), "2026-12-14");
  assert.equal(firstDay("all", now), null);
  assert.equal(clockDuration(3_725_000), "1:02:05");
  setLanguage("pt", "");
  const day = {
    key: "k", day: "2026-12-20", address: "10.0.0.1", name: "=Loja; 1", endedAt: 0, activeMs: 3_600_000,
    downMs: 60_000, sent: 200, lost: 3, failures: 1, avg: 23.4, min: 10, max: 90,
  };
  const old = { ...day, day: "2026-11-01" };
  const lines = daysReport([day, old], (d) => d.name, "week", now).trimEnd().split("\r\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0].split(";")[0], "Data");
  assert.equal(lines[1], `20/12/2026;"'=Loja; 1";10.0.0.1;1:00:00;0:01:00;200;3;1,5;1;10;23;90`);
  setLanguage("en", "");
  const incident: Incident = {
    id: "i", address: "10.0.0.1", name: "Store", startedAt: now - 120_000, endedAt: now - 60_000, lost: 60,
    kind: "timeout", state: "recovered", excerpt: [],
  };
  const failures = failuresReport([incident], (i) => i.name, "today", now).trimEnd().split("\r\n");
  assert.equal(failures[1], '"Dec 20, 2026 14:58:00","Dec 20, 2026 14:59:00",0:01:00,Store,10.0.0.1,Request timed out.,60,Recovered');
});

test("a ping can leave from a chosen address of this computer", () => {
  assert.equal(parseAddress("8.8.8.8 via 192.168.7.10"), "8.8.8.8 via 192.168.7.10");
  assert.equal(parseAddress(" ping Google.com:443  VIA 10.0.0.5 "), "google.com:443 via 10.0.0.5");
  assert.equal(parseAddress("8.8.8.8 via eth0"), null);
  assert.equal(parseAddress("8.8.8.8 via 300.1.1.1"), null);
  assert.equal(parseAddress("https://site.com via 10.0.0.5"), null);
  assert.deepEqual(splitSource("8.8.8.8 via 10.0.0.5"), { base: "8.8.8.8", source: "10.0.0.5" });
  assert.deepEqual(splitSource("8.8.8.8"), { base: "8.8.8.8", source: null });
  assert.deepEqual(splitPort("google.com:443 via 10.0.0.5"), { host: "google.com", port: 443 });
  assert.equal(hostOf("8.8.8.8 via 10.0.0.5"), "8.8.8.8");
  assert.equal(withSource("https://site.com", "10.0.0.5"), "https://site.com");
  assert.equal(withSource("8.8.8.8", null), "8.8.8.8");
});

test("text files have the names and words the Rust side writes", () => {
  assert.equal(folderName("https://site.com/a?b"), "https___site.com_a_b");
  assert.equal(folderName("8.8.8.8 via 192.168.7.10"), "8.8.8.8 via 192.168.7.10");
  assert.equal(folderName("fe80::1"), "fe80__1");
  const noon = new Date(2026, 11, 22, 12).getTime();
  assert.equal(fileOf("D:\\Pings\\", "8.8.8.8", noon), "D:\\Pings\\8.8.8.8\\2026-12-22.txt");
  const texts = logTexts();
  assert.match(texts.logOk, /\{from\}.*bytes=32 \S+\{time\} \{ttl\}$/);
  assert.match(texts.logFailFrom, /\{from\}: \{reason\}$/);
  assert.match(texts.logPort, /\{port\}.*\{from\}.*\{time\}$/);
  assert.match(texts.logStarted, /^—.*\{time\}.*\{own\} —$/);
  for (const text of Object.values(texts)) assert.doesNotMatch(text, /\{rest\}/);
});
