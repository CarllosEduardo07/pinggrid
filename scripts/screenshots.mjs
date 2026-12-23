// Takes the pictures in docs/ with made-up data: `node scripts/screenshots.mjs`.
// The interface runs in Edge with a stand-in for the Rust side, so nothing of
// the real network ever shows. Needs Edge, which Windows brings.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "docs");
const PORT = 9444;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs in the page before the app: answers what the Rust side would. */
function standIn() {
  const callbacks = new Map();
  const listeners = new Map();
  let next = 1;
  window.emitDemo = (event, payload) => {
    for (const id of listeners.get(event) ?? []) callbacks.get(id)?.({ event, id, payload });
  };
  const target = (name, address, group) => ({ id: address, name, address, group });
  const settings = {
    language: "pt", color: "black", textSize: "normal", intervalMs: 1000, timeoutMs: 2000, alertAfter: 3, sound: false,
    notify: false, reopen: true, sideHidden: false, closedGroups: [], slowMs: 150, startWithWindows: false,
    closeToTray: true, trayHintShown: true, lossPercent: 0, muted: {}, globalShow: "Ctrl+Alt+P", globalMini: "Ctrl+Alt+N",
    savePings: true, pingsFolder: "", keepAwake: true,
  };
  const config = {
    targets: [
      target("Google pela fibra", "8.8.8.8 via 192.168.7.10", "Internet"),
      target("Google pelo 4G", "8.8.8.8 via 192.168.8.10", "Internet"),
      target("Site da loja", "https://loja.example.com", "Internet"),
      target("Servidor (RDP)", "192.168.7.20:3389", "Escritório"),
      target("Impressora", "192.168.7.40", "Escritório"),
      target("Câmera da entrada", "192.168.7.50", "Escritório"),
    ],
    settings,
  };
  config.open = config.targets.map((t) => t.address);
  const network = (name, ip, kind, gateway) => ({ name, description: name, kind, ip, prefix: 24, gateway, mac: null });
  const device = (ip, over) => ({
    ip, ms: 2, ttl: 64, mac: null, vendor: null, privateMac: false, dns: null, netbios: null, workgroup: null, mdns: null,
    upnp: null, services: [], checked: true, web: null, thisPc: false, gateway: false, done: true, ...over,
  });
  const mac = (n) => `02:00:5E:10:00:${n.toString(16).padStart(2, "0").toUpperCase()}`;
  const devices = [
    device("192.168.7.1", { ms: 1, mac: mac(1), vendor: "TP-Link", dns: "roteador.lan", gateway: true, services: [53, 80, 443], web: { port: 80, secure: false, status: 200, title: "Archer AX55", server: null } }),
    device("192.168.7.10", { ms: 0, ttl: 128, mac: mac(2), vendor: "Dell", netbios: "RECEPCAO", thisPc: true, services: [445] }),
    device("192.168.7.20", { ttl: 128, mac: mac(3), vendor: "Hewlett Packard", netbios: "SERVIDOR", workgroup: "LOJA", services: [80, 445, 3389] }),
    device("192.168.7.25", { ms: 9, mac: mac(4), vendor: "Apple", friendly: "iPhone de Ana", model: "iPhone14,2", mdns: "iPhone-de-Ana.local", services: [62078] }),
    device("192.168.7.31", { ms: 14, mac: mac(5), vendor: "Samsung", friendly: "TV da Sala", mdns: "tv-sala.local", announces: ["googlecast"], services: [8009] }),
    device("192.168.7.40", { ms: 3, mac: mac(6), vendor: "Epson", dns: "epson-l3250.lan", services: [80, 631, 9100], web: { port: 80, secure: false, status: 200, title: "EPSON L3250", server: null } }),
    device("192.168.7.50", { ms: 4, mac: mac(7), vendor: "Intelbras", services: [80, 554, 37777] }),
    device("192.168.7.60", { ms: 1, mac: mac(8), vendor: "Synology", dns: "backup.lan", services: [22, 445, 5000] }),
  ];
  const answers = {
    load_config: () => config,
    log_place: () => ({ on: true, folder: "C:\\Users\\Ana\\Documents\\PingGrid\\Pings", defaultFolder: "C:\\Users\\Ana\\Documents\\PingGrid\\Pings", dataFolder: "C:\\Users\\Ana\\AppData\\Roaming\\app.pinggrid.desktop" }),
    load_incidents: () => [], load_records: () => [], save_config: () => [], shortcut_errors: () => [], mini_open: () => false,
    net_networks: () => [network("Ethernet", "192.168.7.10", "ethernet", "192.168.7.1"), network("Wi-Fi", "192.168.8.10", "wifi", "192.168.8.1")],
    net_shares: () => [{ name: "Vendas", remark: "Planilhas da loja", kind: "disk" }, { name: "Fotos", remark: "", kind: "disk" }],
    net_detect: () => [], net_load: () => null, nmap_path: () => null,
    net_scan: () => {
      setTimeout(() => {
        for (const found of devices) emitDemo("net-device", { id: 1, device: found });
        emitDemo("net-end", { id: 1, stopped: false });
      }, 2600);
      return 1;
    },
    net_ports: ({ hosts }) => {
      const names = { 22: "ssh", 80: "http", 443: "https", 3389: "ms-wbt-server", 5900: "vnc" };
      const open = { "192.168.7.10": [3389], "192.168.7.20": [22, 3389], "192.168.7.60": [22], "192.168.7.50": [23] };
      setTimeout(() => {
        for (const ip of hosts) {
          for (const port of open[ip] ?? []) emitDemo("ports-open", { id: 2, ip, port, service: names[port] ?? null });
          emitDemo("ports-host", { id: 2, ip, open: open[ip] ?? [], closed: [], filtered: [] });
        }
        emitDemo("ports-end", { id: 2, stopped: false });
      }, 1200);
      return 2;
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    transformCallback: (callback) => (callbacks.set(next, callback), next++),
    unregisterCallback: (id) => callbacks.delete(id),
    convertFileSrc: (path) => path,
    invoke: async (command, args) => {
      if (command === "plugin:event|listen") {
        listeners.set(args.event, [...(listeners.get(args.event) ?? []), args.handler]);
        return args.handler;
      }
      return answers[command]?.(args) ?? null;
    },
  };
  /** Two minutes of answers for every open pane. */
  window.fillPanes = () => {
    const now = Date.now();
    const base = { "8.8.8.8 via 192.168.7.10": 12, "8.8.8.8 via 192.168.8.10": 178, "https://loja.example.com": 96, "192.168.7.20:3389": 2, "192.168.7.40": 3, "192.168.7.50": 4 };
    for (const [address, ms] of Object.entries(base)) {
      const host = address.replace(/^https:\/\/| via .*|:\d+$/g, "");
      const web = address.startsWith("https");
      const ip = web ? "203.0.113.25" : host;
      emitDemo("resolved", { address, ip });
      emitDemo("local", { address, ip: address.split(" via ")[1] ?? "192.168.7.10" });
      for (let i = 120; i > 0; i--) {
        const wave = Math.round(ms * (1 + 0.18 * Math.sin(i / 5) + 0.12 * Math.sin(i * 2.3)));
        const down = address === "192.168.7.50" && i <= 9;
        emitDemo("line", { address, line: down ? { ts: now - i * 1000, kind: "timeout", from: null, ms: 0, ttl: null } : { ts: now - i * 1000, kind: "ok", from: ip, ms: wave, ttl: web ? null : 64, status: web ? 200 : undefined } });
      }
    }
  };
}

const server = await createServer({ root, logLevel: "error", server: { port: 1430, strictPort: true } });
await server.listen();
const profile = mkdtempSync(join(tmpdir(), "pinggrid-shots-"));
const edge = spawn(
  join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "about:blank"],
  { stdio: "ignore" },
);

try {
  let page;
  for (let i = 0; i < 60 && !page; i++) {
    await sleep(250);
    const pages = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json(), () => []);
    page = pages.find((p) => p.type === "page");
  }
  if (!page) throw new Error("Edge did not start");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve) => (socket.onopen = resolve));
  const waiting = new Map();
  let id = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) waiting.get(message.id)(message.result);
    else if (message.method === "Runtime.exceptionThrown") console.error(message.params.exceptionDetails.exception?.description);
  };
  const send = (method, params = {}) => new Promise((resolve) => (waiting.set(++id, resolve), socket.send(JSON.stringify({ id, method, params }))));
  const run = (expression) => send("Runtime.evaluate", { expression, awaitPromise: true });
  const shot = async (name) => {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(out, `${name}.png`), Buffer.from(data, "base64"));
    console.log(`docs/${name}.png`);
  };

  mkdirSync(out, { recursive: true });
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 860, deviceScaleFactor: 1.5, mobile: false });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `(${standIn})()` });
  await send("Page.navigate", { url: "http://localhost:1430/" });
  await sleep(2500);
  await run("fillPanes()");
  await sleep(800);
  await shot("pings");
  await run("document.getElementById('open-settings').click(); document.querySelectorAll('dialog [role=tab]')[1].click()");
  await sleep(300);
  await shot("salvar-pings");
  await run("document.querySelector('dialog .actions .quiet').click(); document.getElementById('go-network').click()");
  await sleep(700);
  await run("document.querySelector('.net-go').click()");
  await sleep(3400);
  await run(`document.querySelector('.net-table tr[data-ip="192.168.7.20"] .col-name, .net-table tr[data-ip="192.168.7.20"]').click()`);
  await sleep(500);
  await shot("rede");
  await run(`document.querySelector('.net-detail-head .icon').click();
    const pick = document.querySelector('.net-port-pick'); pick.value = 'remote'; pick.dispatchEvent(new Event('change'));
    document.querySelector('.net-go').click()`);
  await sleep(4600);
  await shot("portas");
  await send("Browser.close");
} finally {
  edge.kill();
  await server.close();
  await sleep(500);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    // Edge may still hold a file; Windows clears its temporary folder.
  }
}
process.exit(0);
