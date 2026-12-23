import assert from "node:assert/strict";
import { test } from "node:test";
import { networkRange, parseRange, parseRanges } from "../src/address.ts";
import {
  classify,
  compareBy,
  countPorts,
  matches,
  nameOf,
  otherRangeOf,
  ownerNameOf,
  PORT_SETS,
  portCount,
  portList,
  rangesText,
  readInventory,
  recordScan,
  systemOf,
  tallyPorts,
  toCsv,
  toHtml,
  type Device,
  type Network,
} from "../src/netmodel.ts";

const device = (over: Partial<Device>): Device => ({
  ip: "192.168.0.50",
  ms: 3,
  ttl: 64,
  mac: null,
  vendor: null,
  privateMac: false,
  dns: null,
  netbios: null,
  workgroup: null,
  mdns: null,
  upnp: null,
  services: [],
  checked: true,
  web: null,
  thisPc: false,
  gateway: false,
  done: true,
  ...over,
});

test("guesses what a device is from the best clue", () => {
  assert.equal(classify(device({ thisPc: true, services: [9100] })).kind, "thisPc");
  assert.equal(classify(device({ gateway: true })).kind, "router");
  assert.deepEqual(classify(device({ upnp: { kind: "InternetGatewayDevice" } })), {
    kind: "router",
    clue: "upnp",
    detail: "InternetGatewayDevice",
  });
  assert.deepEqual(classify(device({ services: [80, 9100] })), { kind: "printer", clue: "port", detail: "9100" });
  assert.equal(classify(device({ services: [554] })).kind, "camera");
  assert.equal(classify(device({ services: [62078] })).kind, "phone");
  assert.equal(classify(device({ services: [135, 445, 3389] })).kind, "windows");
  assert.equal(classify(device({ services: [53, 88, 135, 389] })).kind, "server");
  assert.equal(classify(device({ vendor: "Hangzhou Hikvision Digital Technology" })).kind, "camera");
  assert.equal(classify(device({ vendor: "GREE Electric Appliances, INC. OF Zhuhai" })).kind, "smart");
  assert.equal(classify(device({ vendor: "Apple" })).kind, "phone");
  assert.equal(classify(device({ vendor: "Apple", services: [22, 445] })).kind, "mac");
  assert.equal(classify(device({ mdns: "Android-2" })).kind, "phone");
  assert.equal(classify(device({ privateMac: true })).clue, "privateMac");
  assert.equal(classify(device({ services: [22] })).kind, "computer");
  assert.equal(classify(device({ ttl: 255 })).kind, "network");
  assert.equal(classify(device({})).kind, "unknown");
  // A port check adds to what the scan found.
  assert.equal(classify(device({}), [631]).kind, "printer");
});

test("names a device by what it told about itself", () => {
  assert.equal(nameOf(device({ dns: "printer.lan" })), "printer");
  assert.equal(nameOf(device({ dns: "printer.lan", mdns: "HP-Office" })), "HP-Office");
  assert.equal(nameOf(device({ netbios: "DESKTOP-ED", upnp: { name: "Sala" } })), "Sala");
  assert.equal(nameOf(device({})), "");
  assert.equal(systemOf(128), "osWindows");
  assert.equal(systemOf(64), "osUnix");
  assert.equal(systemOf(254), "osNetwork");
  assert.equal(systemOf(null), null);
});

test("remembers devices and tells new and gone ones apart", () => {
  const inventory = readInventory(null);
  const a = device({ ip: "192.168.0.2", mac: "AA:AA:AA:AA:AA:01", netbios: "PC-A" });
  const b = device({ ip: "192.168.0.3", mac: "AA:AA:AA:AA:AA:02" });
  const first = recordScan(inventory, "192.168.0.0/24", [a, b], 1000);
  // Nothing is "new" on the very first scan of a range.
  assert.deepEqual([...first.fresh], []);
  inventory.known["AA:AA:AA:AA:AA:01"].comment = "Sala";

  const c = device({ ip: "192.168.0.4", mac: "AA:AA:AA:AA:AA:03" });
  const second = recordScan(inventory, "192.168.0.0/24", [{ ...a, ip: "192.168.0.9" }, c], 2000);
  assert.deepEqual([...second.fresh], ["AA:AA:AA:AA:AA:03"]);
  assert.deepEqual(second.gone.map((k) => k.ip), ["192.168.0.3"]);
  const kept = inventory.known["AA:AA:AA:AA:AA:01"];
  assert.deepEqual([kept.ip, kept.comment, kept.firstSeen, kept.lastSeen], ["192.168.0.9", "Sala", 1000, 2000]);
  // A device with no MAC is remembered by its address.
  recordScan(inventory, "10.0.0.0/24", [device({ ip: "10.0.0.5" })], 3000);
  assert.ok(inventory.known["ip:10.0.0.5"]);
});

test("reads only network files it understands", () => {
  assert.deepEqual(readInventory({ version: 2, known: {} }).known, {});
  assert.equal(readInventory({ version: 1, known: {}, scans: {}, lastRange: "10.0.0.1-50" }).lastRange, "10.0.0.1-50");
  assert.equal(readInventory("garbage").version, 1);
});

test("sorts and filters the list", () => {
  const list = [device({ ip: "192.168.0.10", ms: 5 }), device({ ip: "192.168.0.9", ms: null }), device({ ip: "192.168.0.100", ms: 1 })];
  const by = (column: "ip" | "ms", descending = false) =>
    [...list].sort((a, b) => compareBy(column, nameOf, () => "", () => 0)(a, b, descending)).map((d) => d.ip);
  assert.deepEqual(by("ip"), ["192.168.0.9", "192.168.0.10", "192.168.0.100"]);
  // No time goes last, both ways.
  assert.deepEqual(by("ms"), ["192.168.0.100", "192.168.0.10", "192.168.0.9"]);
  assert.deepEqual(by("ms", true), ["192.168.0.10", "192.168.0.100", "192.168.0.9"]);
  const printer = device({ vendor: "Brother Industries", services: [9100] });
  assert.ok(matches(printer, "brother 9100"));
  assert.ok(matches(printer, "impressora", ["Impressora"]));
  assert.ok(!matches(printer, "canon"));
  assert.ok(matches(printer, "  "));
});

test("counts and writes port ranges", () => {
  assert.equal(countPorts([[1, 21], [23, 23]]), 22);
  assert.equal(rangesText([[1, 21], [23, 23], [25, 79]]), "1-21, 23, 25-79");
  assert.equal(rangesText([[1, 1], [3, 3], [5, 5]], 2), "1, 3, …");
  assert.equal(portCount("quick"), 98);
  assert.equal(portCount("all"), 65535);
  assert.equal(portCount("80, 443 8000-8002"), 5);
  assert.equal(portCount("80,80"), 1);
  assert.equal(portCount("0"), null);
  assert.equal(portCount("90-80"), null);
  assert.equal(portCount("70000"), null);
  assert.equal(portCount("http"), null);
});

test("filters by open port", () => {
  const pc = device({ ip: "192.168.0.80", services: [445] });
  const open = [445, 3389];
  assert.ok(matches(pc, "porta:3389", [], open));
  assert.ok(matches(pc, "port:80,3389", [], open));
  assert.ok(matches(pc, "porta:3000-4000 192.168", [], open));
  // The 80 of the address is not a port.
  assert.ok(!matches(pc, "porta:80", [], open));
  // Half typed: nothing is hidden yet.
  assert.ok(matches(pc, "porta:", [], open));
  assert.ok(matches(pc, "3389", [], open));
});

test("counts how many devices have each port open", () => {
  assert.deepEqual(tallyPorts([[80, 443], [80], [22, 443, 80]]), [[80, 3], [443, 2], [22, 1]]);
  assert.deepEqual(tallyPorts([]), []);
  for (const spec of Object.values(PORT_SETS)) assert.ok(portList(spec)!.size <= 32, spec);
  assert.equal(portList("quick"), null);
});

test("picks the range of a network", () => {
  assert.equal(networkRange("192.168.0.10", 24), "192.168.0.0/24");
  assert.equal(networkRange("10.1.2.3", 22), "10.1.0.0/22");
  // Too big to scan whole: the /24 around the address.
  assert.equal(networkRange("10.1.2.3", 16), "10.1.2.1-254");
  assert.equal(networkRange("10.1.2.3", 31), "10.1.2.1-254");
  assert.equal((parseRange("10.1.0.0/22") as string[]).length, 1022);
});

test("exports lists that Excel and browsers read", () => {
  assert.equal(toCsv(["Nome", "IP"], [["Sala; TV", "1.2.3.4"], ['Diz "oi"', "5.6.7.8"]]), 'Nome;IP\r\n"Sala; TV";1.2.3.4\r\n"Diz ""oi""";5.6.7.8\r\n');
  const html = toHtml("Rede <casa>", "hoje", ["Nome"], [["<script>x</script>"]]);
  assert.ok(html.includes("Rede &lt;casa&gt;"));
  assert.ok(html.includes("&lt;script&gt;x&lt;/script&gt;"));
  assert.ok(!html.includes("<script>"));
});

test("reads several ranges at once, each address once", () => {
  const all = parseRanges("192.168.0.0/24, 192.168.8.0/23; 192.168.0.10") as string[];
  assert.equal(all.length, 254 + 510);
  assert.equal(all[0], "192.168.0.1");
  assert.equal(parseRanges(" , "), null);
  assert.equal(parseRanges("192.168.0.0/24, banana"), null);
  assert.equal(parseRanges("10.0.0.0/20, 10.1.0.0/24"), "big");
});

test("shows the name an owner gave a device only when it says more", () => {
  const phone = device({ mdns: "Android-2", friendly: "Galaxy de Maria" });
  assert.equal(nameOf(phone), "Android-2");
  assert.equal(ownerNameOf(phone), "Galaxy de Maria");
  assert.equal(ownerNameOf(device({ netbios: "SALA-TV", friendly: "Sala TV" })), "");
  assert.equal(nameOf(device({ friendly: "iPhone de Ana" })), "iPhone de Ana");
});

test("tells laptops, tablets, TVs, speakers and access points apart", () => {
  assert.equal(classify(device({ netbios: "LAPTOP-8F2K1" })).kind, "laptop");
  assert.equal(classify(device({ model: "iPad13,1" })).kind, "tablet");
  assert.equal(classify(device({ model: "iPhone14,2" })).kind, "phone");
  assert.equal(classify(device({ model: "MacBookPro18,1" })).kind, "laptop");
  assert.deepEqual(classify(device({ announces: ["googlecast"] })), { kind: "tv", clue: "announce", detail: "googlecast" });
  assert.equal(classify(device({ announces: ["spotify-connect"] })).kind, "speaker");
  assert.equal(classify(device({ vendor: "TP-Link Systems", services: [80] })).kind, "wifi");
  assert.equal(classify(device({ vendor: "TP-Link Systems" })).kind, "network");
  assert.equal(classify(device({ vendor: "Nintendo Co.,Ltd" })).kind, "console");
});

test("tells when a ping crosses two ranges of the same card", () => {
  const network = (ip: string, prefix: number, index: number): Network => ({
    name: "", description: "", kind: "ethernet", index, ip, prefix, gateway: null, mac: null,
  });
  const networks = [network("172.20.10.50", 24, 18), network("172.20.9.60", 23, 18), network("192.168.56.1", 24, 9)];
  const better = (source: string, target: string) => otherRangeOf(networks, source, target)?.ip ?? null;
  assert.equal(better("172.20.9.60", "172.20.10.70"), "172.20.10.50");
  assert.equal(better("172.20.10.50", "172.20.8.17"), "172.20.9.60");
  // The same range, the internet, another card and an address no longer here.
  assert.equal(better("172.20.9.60", "172.20.8.17"), null);
  assert.equal(better("172.20.9.60", "8.8.8.8"), null);
  assert.equal(better("192.168.56.1", "172.20.10.70"), null);
  assert.equal(better("172.20.7.7", "172.20.10.70"), null);
  assert.equal(better("172.20.9.60", "fe80::1"), null);
});
