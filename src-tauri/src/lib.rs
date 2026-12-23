mod book;
mod desktop;
mod monitor;
mod net;
mod ping;
mod pinglog;
mod storage;
mod trace;
mod tracker;
mod transfer;
mod tray;
mod update;
mod web;

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use serde_json::json;
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, RunEvent, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use book::{Book, Record};
use pinglog::PingLog;
use monitor::{now_ms, Event, Monitors, Sink, Timing};
use storage::{Config, Settings, Target};
use tracker::Incident;
use transfer::{Bundle, Contents, Parts};
use tray::Tray;

struct App {
    config_path: PathBuf,
    config: Mutex<Config>,
    book: Arc<Mutex<Book>>,
    monitors: Monitors,
    /// The text files each ping is saved to, when the user wants them.
    log: Arc<PingLog>,
    /// The file being imported, between choosing it and choosing its parts.
    import: Mutex<Option<Bundle>>,
    tray: Arc<Tray>,
    /// The trace allowed to go on. Starting or stopping one changes it.
    trace_run: AtomicU64,
    /// The new version, to open once this one has closed, and whether it
    /// stays in the notification area.
    update: Mutex<Option<(update::Ready, bool)>>,
    /// Set by "Quit", so closing the window really ends the app.
    quitting: AtomicBool,
    /// The network scan allowed to go on, as with traces.
    scan_run: AtomicU64,
    /// The port check allowed to go on.
    ports_run: AtomicU64,
    /// The Nmap run allowed to go on.
    nmap_run: AtomicU64,
    /// What the user wrote about devices of the network, and the last scan.
    network_path: PathBuf,
    /// Global shortcuts in use: the id Windows reports, and what it does.
    shortcuts: Mutex<Vec<(u32, &'static str)>>,
    /// Shortcuts that could not be taken, usually because another program has them.
    shortcut_errors: Mutex<Vec<String>>,
}

const MINI: &str = "mini";
const MINI_WIDTH: f64 = 248.0;

fn main_window(handle: &AppHandle) -> Option<WebviewWindow> {
    handle.get_webview_window("main")
}

fn show_window(handle: &AppHandle) {
    if let Some(window) = main_window(handle) {
        desktop::save_memory(&window, false);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn hide_window(handle: &AppHandle) {
    if let Some(window) = main_window(handle) {
        let _ = window.hide();
        desktop::save_memory(&window, true);
        let _ = handle.emit("window-hidden", ());
    }
}

/// Shows the window, or hides it to the tray if it is already in front.
fn toggle_window(handle: &AppHandle) {
    let window = main_window(handle);
    let in_front = window.as_ref().is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false));
    if in_front {
        hide_window(handle);
    } else {
        show_window(handle);
    }
}

fn save_now(app: &App) {
    let config = app.config.lock().unwrap();
    if let Err(error) = storage::save_config(&app.config_path, &config) {
        eprintln!("config: {error}");
    }
}

/// Whether a point is on one of the screens, so a window saved on a monitor
/// that was unplugged does not open out of sight.
fn on_screen(window: &WebviewWindow, x: i32, y: i32) -> bool {
    window.available_monitors().unwrap_or_default().iter().any(|m| {
        let (p, size) = (m.position(), m.size());
        (p.x..p.x + size.width as i32).contains(&(x + 40)) && (p.y..p.y + size.height as i32).contains(&(y + 10))
    })
}

/// Opens the small always-on-top window with one line per ping. It only
/// draws what `watch_tray` sends, so it costs little.
fn open_mini(handle: &AppHandle) -> tauri::Result<()> {
    if handle.get_webview_window(MINI).is_some() {
        return Ok(());
    }
    let window = WebviewWindowBuilder::new(handle, MINI, WebviewUrl::App("mini.html".into()))
        .title("PingGrid mini")
        .inner_size(MINI_WIDTH, 72.0)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .shadow(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .visible(false)
        .build()?;
    let app = handle.state::<App>();
    let saved = {
        let config = app.config.lock().unwrap();
        (config.mini.x, config.mini.y)
    };
    let position = match saved {
        (Some(x), Some(y)) if on_screen(&window, x, y) => Some(PhysicalPosition::new(x, y)),
        // Top right of the main screen, below the title bars of maximized windows.
        _ => window.primary_monitor()?.map(|m| {
            let scale = m.scale_factor();
            let x = m.position().x + m.size().width as i32 - ((MINI_WIDTH + 18.0) * scale) as i32;
            PhysicalPosition::new(x, m.position().y + (56.0 * scale) as i32)
        }),
    };
    if let Some(position) = position {
        window.set_position(position)?;
    }
    window.show()
}

fn toggle_mini(handle: &AppHandle) {
    let open = match handle.get_webview_window(MINI) {
        Some(window) => {
            let _ = window.destroy();
            false
        }
        None => match open_mini(handle) {
            Ok(()) => true,
            Err(error) => {
                eprintln!("mini: {error}");
                false
            }
        },
    };
    let app = handle.state::<App>();
    app.config.lock().unwrap().mini.open = open;
    save_now(&app);
    let _ = handle.emit("mini", open);
}

/// Takes the global shortcuts from the settings. Those another program
/// already holds are listed in `shortcut_errors`.
fn apply_shortcuts(handle: &AppHandle) -> Vec<String> {
    let app = handle.state::<App>();
    let wanted = {
        let settings = &app.config.lock().unwrap().settings;
        [(settings.global_show.clone(), "show"), (settings.global_mini.clone(), "mini")]
    };
    let manager = handle.global_shortcut();
    let _ = manager.unregister_all();
    let mut active = Vec::new();
    let mut failed = Vec::new();
    for (text, action) in wanted {
        if text.trim().is_empty() {
            continue;
        }
        match text.parse::<Shortcut>() {
            Ok(shortcut) if manager.register(shortcut).is_ok() => active.push((shortcut.id(), action)),
            _ => failed.push(text),
        }
    }
    *app.shortcuts.lock().unwrap() = active;
    *app.shortcut_errors.lock().unwrap() = failed.clone();
    failed
}

fn on_shortcut(handle: &AppHandle, shortcut: &Shortcut) {
    let action = handle.state::<App>().shortcuts.lock().unwrap().iter().find(|(id, _)| *id == shortcut.id()).map(|a| a.1);
    match action {
        Some("show") => toggle_window(handle),
        Some("mini") => toggle_mini(handle),
        _ => {}
    }
}

fn on_tray_menu(handle: &AppHandle, id: &str) {
    match id {
        "open" => show_window(handle),
        "mini" => toggle_mini(handle),
        "toggle" => {
            let _ = handle.emit("tray", json!({ "action": "toggle" }));
        }
        "settings" => {
            show_window(handle);
            let _ = handle.emit("tray", json!({ "action": "settings" }));
        }
        "quit" => {
            handle.state::<App>().quitting.store(true, Ordering::SeqCst);
            handle.exit(0);
        }
        _ => {
            if let Some(address) = id.strip_prefix("row:") {
                show_window(handle);
                let _ = handle.emit("tray", json!({ "action": "focus", "address": address }));
            }
        }
    }
}

/// Keeps the notification area in step with the pings, once a second.
fn watch_tray(handle: AppHandle) {
    let mut built = None;
    loop {
        thread::sleep(Duration::from_secs(1));
        let app = handle.state::<App>();
        let (open, slow_ms) = {
            let config = app.config.lock().unwrap();
            let name = |address: &String| {
                config.targets.iter().find(|t| &t.address == address).map_or(address.clone(), |t| t.name.clone())
            };
            let open: Vec<_> = config
                .open
                .iter()
                .map(|address| tray::Open { address: address.clone(), name: name(address), running: false })
                .collect();
            (open, config.settings.slow_ms)
        };
        let open: Vec<_> =
            open.into_iter().map(|o| tray::Open { running: app.monitors.is_running(&o.address), ..o }).collect();
        let any_running = app.monitors.any_running();
        let now = now_ms();
        if let Err(error) = app.tray.refresh(&handle, &mut built, &open, slow_ms, any_running, now) {
            eprintln!("tray: {error}");
            built = None;
        }
        if handle.get_webview_window(MINI).is_some() {
            let _ = handle.emit_to(MINI, "mini-rows", app.tray.mini(&open, slow_ms, now));
        }
    }
}

/// Keeps hand-edited values inside a range the ping loop can live with.
fn timing_of(settings: &Settings) -> (u64, u32) {
    (settings.interval_ms.clamp(200, 3_600_000), settings.timeout_ms.clamp(100, 60_000))
}

/// The longest normal wait between two lines, with room for a slow name lookup.
fn max_gap(timing: &Timing) -> i64 {
    let interval = timing.interval_ms.load(Ordering::Relaxed) as i64;
    interval + i64::from(timing.timeout_ms.load(Ordering::Relaxed)) + 30_000
}

fn today() -> String {
    let mut now = unsafe { std::mem::zeroed() };
    unsafe { windows_sys::Win32::System::SystemInformation::GetLocalTime(&mut now) };
    format!("{:04}-{:02}-{:02}", now.wYear, now.wMonth, now.wDay)
}

fn text(error: impl ToString) -> String {
    error.to_string()
}

#[tauri::command]
fn load_config(app: State<App>) -> Config {
    app.config.lock().unwrap().clone()
}

#[tauri::command]
fn load_incidents(app: State<App>) -> Vec<Incident> {
    app.book.lock().unwrap().incidents.items().to_vec()
}

#[tauri::command]
fn load_records(app: State<App>) -> Vec<Record> {
    app.book.lock().unwrap().records.items().to_vec()
}

/// Saves what the interface owns. Returns the global shortcuts that could
/// not be taken, when they changed.
#[tauri::command]
fn save_config(handle: AppHandle, app: State<App>, mut config: Config) -> Result<Vec<String>, String> {
    let (interval, timeout) = timing_of(&config.settings);
    app.monitors.timing.interval_ms.store(interval, Ordering::Relaxed);
    app.monitors.timing.timeout_ms.store(timeout, Ordering::Relaxed);
    let mut current = app.config.lock().unwrap();
    // The mini window belongs to the app; the interface may hold an old copy.
    config.mini = current.mini.clone();
    let startup = config.settings.start_with_windows;
    let startup_changed = current.settings.start_with_windows != startup;
    let keys = |s: &Settings| (s.global_show.clone(), s.global_mini.clone());
    let shortcuts_changed = keys(&current.settings) != keys(&config.settings);
    storage::save_config(&app.config_path, &config).map_err(text)?;
    app.log.configure(config.settings.save_pings, &config.settings.pings_folder);
    *current = config;
    drop(current);
    if startup_changed {
        desktop::start_with_windows(startup).map_err(text)?;
    }
    Ok(if shortcuts_changed { apply_shortcuts(&handle) } else { Vec::new() })
}

#[tauri::command]
fn shortcut_errors(app: State<App>) -> Vec<String> {
    app.shortcut_errors.lock().unwrap().clone()
}

// Creating a window from a synchronous command would block on Windows.
#[tauri::command]
async fn switch_mini(handle: AppHandle) {
    toggle_mini(&handle);
}

#[tauri::command]
fn mini_open(app: State<App>) -> bool {
    app.config.lock().unwrap().mini.open
}

/// The mini window grows with its lines.
#[tauri::command]
fn fit_mini(window: WebviewWindow, height: f64) -> Result<(), String> {
    window.set_size(LogicalSize::new(MINI_WIDTH, height.clamp(40.0, 900.0))).map_err(text)
}

/// From the mini window: brings the main window up, on one ping if given.
#[tauri::command]
fn show_main(handle: AppHandle, address: Option<String>) {
    show_window(&handle);
    if let Some(address) = address {
        let _ = handle.emit_to("main", "tray", json!({ "action": "focus", "address": address }));
    }
}

/// The networks this computer is on, the one with internet first.
#[tauri::command]
fn net_networks() -> Vec<net::adapters::Network> {
    net::adapters::list()
}

/// The router a target goes through, when there is a route just for it.
#[tauri::command]
fn detour_of(ip: String) -> Option<String> {
    net::detour::router_of(ip.parse().ok()?).map(|router| router.to_string())
}

/// Sends a target through the router of the range the ping leaves from.
/// Windows asks the user for permission.
#[tauri::command]
async fn detour_add(ip: String, port: Option<u16>, source: String) -> Result<&'static str, String> {
    let (ip, source) = (ip.parse().map_err(text)?, source.parse().map_err(text)?);
    tauri::async_runtime::spawn_blocking(move || net::detour::ask_add(ip, port, source)).await.map_err(text)
}

#[tauri::command]
async fn detour_remove(ip: String) -> Result<&'static str, String> {
    let ip = ip.parse().map_err(text)?;
    tauri::async_runtime::spawn_blocking(move || net::detour::ask_remove(ip)).await.map_err(text)
}

/// Other networks this computer reaches: a modem's, routes, usual routers.
#[tauri::command]
async fn net_detect() -> Result<Vec<net::detect::Found>, String> {
    tauri::async_runtime::spawn_blocking(|| net::detect::find(&net::adapters::list())).await.map_err(text)
}

/// Sends progress at most every 150 ms, and always the last one.
struct Throttle(Mutex<std::time::Instant>);

impl Throttle {
    fn new() -> Self {
        Throttle(Mutex::new(std::time::Instant::now() - Duration::from_secs(1)))
    }

    fn ready(&self, last: bool) -> bool {
        let mut at = self.0.lock().unwrap();
        if last || at.elapsed() >= Duration::from_millis(150) {
            *at = std::time::Instant::now();
            return true;
        }
        false
    }
}

/// Finds the devices of a list of addresses. Each device arrives as
/// `net-device` every time more is known about it; then `net-end`. `ports`
/// are the ones about to be checked, tried here on addresses that stay quiet.
#[tauri::command]
fn net_scan(
    handle: AppHandle,
    app: State<App>,
    addresses: Vec<String>,
    services: bool,
    ports: Option<String>,
) -> Result<u64, String> {
    let ips: Vec<std::net::Ipv4Addr> = addresses.iter().filter_map(|a| a.parse().ok()).collect();
    if ips.is_empty() || ips.len() > net::discover::MAX_ADDRESSES {
        return Err("scanSize".into());
    }
    let knock = match ports {
        Some(spec) => net::ports::profile(&spec).ok_or("portsInvalid")?,
        None => Vec::new(),
    };
    let id = app.scan_run.fetch_add(1, Ordering::SeqCst) + 1;
    thread::spawn(move || {
        let app = handle.state::<App>();
        let keep_going = || app.scan_run.load(Ordering::SeqCst) == id;
        let throttle = Throttle::new();
        let emit = |device: &net::discover::Device| {
            let _ = handle.emit_to("main", "net-device", json!({ "id": id, "device": device }));
        };
        let progress = |done: usize, total: usize, learning: usize| {
            if throttle.ready(done == total && learning == 0) {
                let _ = handle.emit_to(
                    "main",
                    "net-progress",
                    json!({ "id": id, "done": done, "total": total, "learning": learning }),
                );
            }
        };
        net::discover::run(&ips, net::discover::Options { services, knock }, &keep_going, &emit, &progress);
        let _ = handle.emit_to("main", "net-end", json!({ "id": id, "stopped": !keep_going() }));
    });
    Ok(id)
}

#[tauri::command]
fn net_scan_stop(app: State<App>) {
    app.scan_run.fetch_add(1, Ordering::SeqCst);
}

/// What an open port runs: a web page's title and server, or the first line
/// a service says.
fn describe_port(ip: std::net::Ipv4Addr, port: u16) -> serde_json::Value {
    use net::ports;
    let known = ports::service(port);
    let secure = matches!(known, Some("https" | "https-alt"));
    let web = secure || matches!(known, Some("http" | "http-proxy" | "upnp-http"));
    let read_page = |secure: bool| {
        let url = format!("{}://{ip}:{port}/", if secure { "https" } else { "http" });
        web::page(&url, 2500, 64 * 1024).map(|page| {
            json!({
                "service": if secure { "https" } else { "http" },
                "title": web::title(&page.body),
                "server": page.server,
                "status": page.status,
            })
        })
    };
    if web {
        return read_page(secure).unwrap_or(serde_json::Value::Null);
    }
    if let Some(banner) = ports::banner((ip, port).into(), 1500) {
        return json!({ "service": ports::service_of_banner(&banner), "banner": banner });
    }
    // An unknown port that stays quiet may still be a web page.
    if known.is_none() {
        if let Some(found) = read_page(false) {
            return found;
        }
    }
    serde_json::Value::Null
}

/// Checks ports of one or more devices. Open ports arrive as `ports-open`
/// at once, each device's summary as `ports-host`, what runs on open ports
/// as `ports-detail`; then `ports-end`.
#[tauri::command]
fn net_ports(handle: AppHandle, app: State<App>, hosts: Vec<String>, spec: String) -> Result<u64, String> {
    use net::ports::{self, State as Port};
    let list = ports::profile(&spec).ok_or("portsInvalid")?;
    let hosts: Vec<std::net::Ipv4Addr> = hosts.iter().filter_map(|h| h.parse().ok()).collect();
    if hosts.is_empty() {
        return Err("portsInvalid".into());
    }
    let id = app.ports_run.fetch_add(1, Ordering::SeqCst) + 1;
    thread::spawn(move || {
        let app = handle.state::<App>();
        let keep_going = || app.ports_run.load(Ordering::SeqCst) == id;
        let networks = net::adapters::list();
        let together = ports::hosts_together(hosts.len(), list.len());
        let next = std::sync::atomic::AtomicUsize::new(0);
        let done = std::sync::atomic::AtomicUsize::new(0);
        let total = hosts.len() * list.len();
        let throttle = Throttle::new();
        let emit = |event: &str, payload: serde_json::Value| {
            let _ = handle.emit_to("main", event, payload);
        };
        thread::scope(|scope| {
            for _ in 0..together {
                scope.spawn(|| loop {
                    let index = next.fetch_add(1, Ordering::SeqCst);
                    if index >= hosts.len() || !keep_going() {
                        break;
                    }
                    let ip = hosts[index];
                    let timeout = if networks.iter().any(|n| n.contains(ip)) { 700 } else { 1500 };
                    let targets: Vec<std::net::SocketAddr> = list.iter().map(|&p| (ip, p).into()).collect();
                    let mut states = vec![Port::Filtered; list.len()];
                    let open_now = |port: u16| {
                        emit("ports-open", json!({ "id": id, "ip": ip.to_string(), "port": port, "service": ports::service(port) }));
                    };
                    ports::scan(&targets, timeout, 1024 / together, &keep_going, &mut |k, state, _| {
                        states[k] = state;
                        if state == Port::Open {
                            open_now(list[k]);
                        }
                        let count = done.fetch_add(1, Ordering::SeqCst) + 1;
                        if throttle.ready(count == total) {
                            emit("ports-progress", json!({ "id": id, "done": count, "total": total }));
                        }
                    });
                    // A lost packet looks like a firewall: ask silent ports once
                    // more, unless the device ignores a long list whole.
                    let silent: Vec<usize> = (0..list.len()).filter(|&k| states[k] == Port::Filtered).collect();
                    if keep_going() && !silent.is_empty() && silent.len() <= 300 && (silent.len() < list.len() || list.len() <= 16) {
                        let again: Vec<std::net::SocketAddr> = silent.iter().map(|&k| targets[k]).collect();
                        ports::scan(&again, timeout * 2, 1024 / together, &keep_going, &mut |j, state, _| {
                            states[silent[j]] = state;
                            if state == Port::Open {
                                open_now(list[silent[j]]);
                            }
                        });
                    }
                    if !keep_going() {
                        break;
                    }
                    let pick = |wanted: Port| -> Vec<u16> {
                        list.iter().zip(&states).filter(|(_, s)| **s == wanted).map(|(p, _)| *p).collect()
                    };
                    let open = pick(Port::Open);
                    emit(
                        "ports-host",
                        json!({
                            "id": id,
                            "ip": ip.to_string(),
                            "open": open,
                            "closed": ports::ranges(&pick(Port::Closed)),
                            "filtered": ports::ranges(&pick(Port::Filtered)),
                        }),
                    );
                    thread::scope(|details| {
                        for &port in open.iter().take(64) {
                            details.spawn(move || {
                                let detail = describe_port(ip, port);
                                if !detail.is_null() {
                                    emit("ports-detail", json!({ "id": id, "ip": ip.to_string(), "port": port, "detail": detail }));
                                }
                            });
                        }
                    });
                });
            }
        });
        emit("ports-end", json!({ "id": id, "stopped": !keep_going() }));
    });
    Ok(id)
}

#[tauri::command]
fn net_ports_stop(app: State<App>) {
    app.ports_run.fetch_add(1, Ordering::SeqCst);
}

/// Shared folders and printers of a computer. Err "5" means a password is needed.
#[tauri::command]
async fn net_shares(ip: String) -> Result<Vec<net::shares::Share>, String> {
    let ip: IpAddr = ip.parse().map_err(text)?;
    tauri::async_runtime::spawn_blocking(move || net::shares::list(&ip.to_string()).map_err(|code| code.to_string()))
        .await
        .map_err(text)?
}

#[tauri::command]
fn net_wake(mac: String) -> Result<(), String> {
    let mac = net::parse_mac(&mac).ok_or("mac")?;
    let broadcasts: Vec<std::net::Ipv4Addr> = net::adapters::list().iter().map(|n| n.broadcast()).collect();
    net::wake::send(&mac, &broadcasts).map_err(text)
}

/// Opens something the way a double click would.
fn shell_open(file: &str, parameters: Option<&str>) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (verb, file) = (wide("open"), wide(file));
    let parameters = parameters.map(wide);
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            parameters.as_ref().map_or(std::ptr::null(), |p| p.as_ptr()),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize > 32 {
        Ok(())
    } else {
        Err(format!("open {}", result as isize))
    }
}

/// Opens a device's page, remote desktop or shared folders with Windows.
/// Only addresses are taken, never commands or paths.
#[tauri::command]
fn net_open(kind: String, ip: String, port: Option<u16>, share: Option<String>) -> Result<(), String> {
    let ip: IpAddr = ip.parse().map_err(text)?;
    let host = match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => format!("[{v6}]"),
    };
    let with_port = |default: u16| match port {
        Some(p) if p != default => format!("{host}:{p}"),
        _ => host.clone(),
    };
    let (file, parameters) = match kind.as_str() {
        "http" => (format!("http://{}/", with_port(80)), None),
        "https" => (format!("https://{}/", with_port(443)), None),
        "rdp" => ("mstsc.exe".to_string(), Some(format!("/v:{}", with_port(3389)))),
        "share" => {
            let name = share.unwrap_or_default();
            if name.chars().any(|c| matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|')) {
                return Err("share".into());
            }
            let path = if name.is_empty() { format!("\\\\{host}") } else { format!("\\\\{host}\\{name}") };
            (path, None)
        }
        _ => return Err("kind".into()),
    };
    shell_open(&file, parameters.as_deref())
}

/// Where Nmap is, if the user installed it.
#[tauri::command]
fn nmap_path() -> Option<String> {
    net::nmap::find().map(|p| p.display().to_string())
}

/// Runs Nmap on one device; the result arrives as `nmap-end`.
#[tauri::command]
fn nmap_start(handle: AppHandle, app: State<App>, ip: String) -> Result<u64, String> {
    let ip: IpAddr = ip.parse().map_err(text)?;
    let exe = net::nmap::find().ok_or("nmapMissing")?;
    let id = app.nmap_run.fetch_add(1, Ordering::SeqCst) + 1;
    thread::spawn(move || {
        let app = handle.state::<App>();
        let keep_going = || app.nmap_run.load(Ordering::SeqCst) == id;
        let payload = match net::nmap::scan(&exe, &ip.to_string(), &keep_going) {
            Ok(result) => json!({ "id": id, "ip": ip.to_string(), "result": result }),
            Err(error) => json!({ "id": id, "ip": ip.to_string(), "error": error }),
        };
        let _ = handle.emit_to("main", "nmap-end", payload);
    });
    Ok(id)
}

#[tauri::command]
fn nmap_stop(app: State<App>) {
    app.nmap_run.fetch_add(1, Ordering::SeqCst);
}

/// Notes on devices and the last scan of each network, kept by the interface.
#[tauri::command]
fn net_load(app: State<App>) -> serde_json::Value {
    std::fs::read_to_string(&app.network_path)
        .ok()
        .and_then(|text| serde_json::from_str(text.trim_start_matches('\u{feff}')).ok())
        .unwrap_or(serde_json::Value::Null)
}

#[tauri::command]
fn net_save(app: State<App>, data: serde_json::Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(&data).map_err(text)?;
    storage::write_atomic(&app.network_path, &bytes).map_err(text)
}

#[tauri::command]
fn set_tray_texts(app: State<App>, texts: HashMap<String, String>) {
    app.tray.set_texts(texts);
}

/// Starts finding the route to an address and returns the trace's number.
/// Hops arrive as `trace-hop` events, and the end as `trace-end`.
#[tauri::command]
fn start_trace(handle: AppHandle, app: State<App>, address: String) -> u64 {
    let id = app.trace_run.fetch_add(1, Ordering::SeqCst) + 1;
    thread::spawn(move || {
        let app = handle.state::<App>();
        let keep_going = || app.trace_run.load(Ordering::SeqCst) == id;
        let end = trace::run(&address, keep_going, |hop| {
            let _ = handle.emit("trace-hop", json!({ "id": id, "hop": hop }));
            // Names can take seconds, so they follow on their own.
            if let Some(ip) = hop.from.as_ref().and_then(|ip| ip.parse().ok()) {
                let (handle, number) = (handle.clone(), hop.hop);
                thread::spawn(move || {
                    if let Some(name) = ping::reverse(ip) {
                        let _ = handle.emit("trace-name", json!({ "id": id, "hop": number, "name": name }));
                    }
                });
            }
        });
        let _ = handle.emit("trace-end", json!({ "id": id, "end": end }));
    });
    id
}

#[tauri::command]
fn stop_trace(app: State<App>) {
    app.trace_run.fetch_add(1, Ordering::SeqCst);
}

/// Saves a report the interface wrote. The byte order mark makes Excel read
/// the accents right. Returns false if the user cancelled.
#[tauri::command]
async fn save_report(
    handle: AppHandle,
    window: WebviewWindow,
    file_name: String,
    content: String,
    html: Option<bool>,
) -> Result<bool, String> {
    let html = html.unwrap_or(false);
    let (filter, extension) = if html { ("HTML", "html") } else { ("CSV", "csv") };
    let chosen = handle
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter(filter, &[extension])
        .set_file_name(file_name)
        .blocking_save_file();
    let Some(path) = chosen else { return Ok(false) };
    let mut bytes = if html { Vec::new() } else { vec![0xEF, 0xBB, 0xBF] };
    bytes.extend_from_slice(content.as_bytes());
    std::fs::write(path.into_path().map_err(text)?, bytes).map_err(text)?;
    Ok(true)
}

/// Where the text files of the pings are.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LogPlace {
    on: bool,
    folder: String,
    default_folder: String,
    /// Where the settings, the days and the failures always are.
    data_folder: String,
}

#[tauri::command]
fn log_place(app: State<App>) -> LogPlace {
    let shown = |path: &std::path::Path| path.display().to_string();
    LogPlace { on: app.log.enabled(), folder: shown(&app.log.folder()), default_folder: shown(app.log.default_folder()), data_folder: app.config_path.parent().map(shown).unwrap_or_default() }
}

/// Saves every line of the text files from a day on as one table. Returns
/// how many, or None if the user cancelled. "noPings" when there is none.
#[tauri::command]
async fn save_pings_report(
    handle: AppHandle,
    window: WebviewWindow,
    file_name: String,
    from: Option<String>,
    names: HashMap<String, String>,
    words: pinglog::ReportWords,
) -> Result<Option<u64>, String> {
    let log = handle.state::<App>().log.clone();
    if !log.has_days(from.as_deref()) {
        return Err("noPings".into());
    }
    let chosen = handle.dialog().file().set_parent(&window).add_filter("CSV", &["csv"]).set_file_name(file_name).blocking_save_file();
    let Some(path) = chosen else { return Ok(None) };
    let path = path.into_path().map_err(text)?;
    let mut out = std::io::BufWriter::new(std::fs::File::create(path).map_err(text)?);
    let count = log.report(&mut out, from.as_deref(), &names, &words).map_err(text)?;
    std::io::Write::flush(&mut out).map_err(text)?;
    Ok(Some(count))
}

/// The words of the text files, in the user's language.
#[tauri::command]
fn set_log_texts(app: State<App>, texts: HashMap<String, String>) {
    app.log.set_texts(texts);
}

/// Asks for a folder. None when the user gives up.
#[tauri::command]
async fn pick_folder(handle: AppHandle, window: WebviewWindow, start: String) -> Result<Option<String>, String> {
    let mut dialog = handle.dialog().file().set_parent(&window);
    if std::path::Path::new(&start).is_dir() {
        dialog = dialog.set_directory(&start);
    }
    match dialog.blocking_pick_folder() {
        Some(path) => Ok(Some(path.into_path().map_err(text)?.display().to_string())),
        None => Ok(None),
    }
}

/// Shows today's file of an address in the Explorer, or the folder of all
/// files. The path always comes from the settings, never from the interface.
#[tauri::command]
fn show_log(app: State<App>, address: Option<String>) -> Result<(), String> {
    if let Some(address) = address {
        let file = app.log.file_for(&address, now_ms());
        if file.exists() {
            return shell_open("explorer.exe", Some(&format!("/select,\"{}\"", file.display())));
        }
        let folder = app.log.address_folder(&address);
        if folder.is_dir() {
            return shell_open(&folder.display().to_string(), None);
        }
    }
    let folder = app.log.folder();
    std::fs::create_dir_all(&folder).map_err(text)?;
    shell_open(&folder.display().to_string(), None)
}

// Stopping a ping reports to the book, so these must not hold the book's lock
// while they call the monitors.

#[tauri::command]
fn start_ping(app: State<App>, address: String, name: String) -> Result<(), String> {
    app.book.lock().unwrap().open(&address, name.clone(), now_ms());
    app.monitors.start(address, name).map_err(text)
}

#[tauri::command]
fn pause_ping(app: State<App>, address: String) -> Result<(), String> {
    app.monitors.stop(&address);
    app.tray.forget(&address);
    app.log.forget(&address);
    let gap = max_gap(&app.monitors.timing);
    app.book.lock().unwrap().pause(&address, now_ms(), gap).map_err(text)
}

#[tauri::command]
fn close_ping(app: State<App>, address: String) -> Result<(), String> {
    app.monitors.stop(&address);
    app.tray.forget(&address);
    app.log.forget(&address);
    let gap = max_gap(&app.monitors.timing);
    app.book.lock().unwrap().close(&address, now_ms(), gap).map_err(text)
}

#[tauri::command]
fn clear_ping(app: State<App>, address: String) -> Result<(), String> {
    let running = app.monitors.stop(&address);
    app.tray.forget(&address);
    let gap = max_gap(&app.monitors.timing);
    let restarted = app.book.lock().unwrap().restart(&address, now_ms(), gap);
    if running {
        let name = restarted.as_ref().cloned().unwrap_or_default();
        app.monitors.start(address, name).map_err(text)?;
    }
    restarted.map(|_| ()).map_err(text)
}

#[tauri::command]
fn set_keep(app: State<App>, address: String, keep: bool) {
    app.book.lock().unwrap().set_keep(&address, keep);
}

#[tauri::command]
fn clear_history(app: State<App>) -> Result<(), String> {
    app.book.lock().unwrap().clear().map_err(text)
}

// File dialogs block, so these commands are async to stay off the main thread.

/// Returns false if the user cancelled.
#[tauri::command]
async fn export_data(
    handle: AppHandle,
    window: WebviewWindow,
    parts: Parts,
    file_name: String,
) -> Result<bool, String> {
    let chosen = handle
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("PingGrid", &["json"])
        .set_file_name(file_name)
        .blocking_save_file();
    let Some(path) = chosen else { return Ok(false) };
    let app = handle.state::<App>();
    let mut bundle = Bundle::new();
    {
        let config = app.config.lock().unwrap();
        bundle.targets = parts.targets.then(|| config.targets.clone());
        bundle.open = parts.open.then(|| config.open.clone());
        bundle.settings = parts.settings.then(|| config.settings.clone());
        let book = app.book.lock().unwrap();
        bundle.records = parts.records.then(|| book.records.items().to_vec());
        bundle.incidents = parts.incidents.then(|| book.incidents.items().to_vec());
    }
    bundle.write(&path.into_path().map_err(text)?)?;
    Ok(true)
}

/// Returns what the chosen file holds, or nothing if the user cancelled.
#[tauri::command]
async fn pick_import(handle: AppHandle, window: WebviewWindow) -> Result<Option<Contents>, String> {
    let chosen = handle
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("PingGrid", &["json"])
        .blocking_pick_file();
    let Some(path) = chosen else { return Ok(None) };
    let bundle = Bundle::read(&path.into_path().map_err(text)?)?;
    let contents = bundle.contents();
    *handle.state::<App>().import.lock().unwrap() = Some(bundle);
    Ok(Some(contents))
}

/// The parts the interface merges itself, because it owns the configuration.
#[derive(Serialize)]
struct Imported {
    targets: Option<Vec<Target>>,
    open: Option<Vec<String>>,
    settings: Option<Settings>,
}

#[tauri::command]
fn apply_import(app: State<App>, parts: Parts) -> Result<Imported, String> {
    let bundle = app.import.lock().unwrap().take().unwrap_or_default();
    let mut book = app.book.lock().unwrap();
    if let Some(records) = bundle.records.filter(|_| parts.records) {
        book.records.merge(records).map_err(text)?;
    }
    if let Some(incidents) = bundle.incidents.filter(|_| parts.incidents) {
        book.incidents.merge(incidents).map_err(text)?;
    }
    Ok(Imported {
        targets: bundle.targets.filter(|_| parts.targets),
        open: bundle.open.filter(|_| parts.open),
        settings: bundle.settings.filter(|_| parts.settings),
    })
}

#[derive(Serialize)]
struct Update {
    current: String,
    latest: String,
    newer: bool,
    /// Already installed once. Still newer means that it did not work.
    tried: bool,
}

/// Holds the last version the app tried to install.
fn tried_file(app: &App) -> PathBuf {
    app.config_path.with_file_name("update.txt")
}

#[tauri::command]
fn app_version(handle: AppHandle) -> String {
    handle.package_info().version.to_string()
}

/// The version that closed to open this one, if an update did it.
#[tauri::command]
fn updated_from() -> Option<String> {
    update::updated_from(&std::env::args().collect::<Vec<_>>()).map(String::from)
}

/// Asks GitHub for the latest version.
#[tauri::command]
async fn update_check(handle: AppHandle) -> Result<Update, String> {
    let current = app_version(handle.clone());
    let release = tauri::async_runtime::spawn_blocking(update::latest).await.map_err(text)??;
    let latest = release.version().to_string();
    let tried = std::fs::read_to_string(tried_file(&handle.state::<App>())).is_ok_and(|version| version.trim() == latest);
    Ok(Update { newer: update::newer(&latest, &current), current, latest, tried })
}

/// Downloads the latest version, closes the app and opens the new one.
#[tauri::command]
async fn update_install(handle: AppHandle) -> Result<(), String> {
    let current = app_version(handle.clone());
    let worker = handle.clone();
    let done = tauri::async_runtime::spawn_blocking(move || {
        let release = update::latest()?;
        if !update::newer(release.version(), &current) {
            return Err("missing");
        }
        let ready = update::prepare(&release, &|percent| {
            let _ = worker.emit("update-progress", percent);
        })?;
        Ok((ready, release.version().to_string()))
    });
    let (ready, latest) = done.await.map_err(text)??;
    let app = handle.state::<App>();
    let _ = std::fs::write(tried_file(&app), latest);
    let hidden = main_window(&handle).is_some_and(|window| !window.is_visible().unwrap_or(true));
    *app.update.lock().unwrap() = Some((ready, hidden));
    app.quitting.store(true, Ordering::SeqCst);
    handle.exit(0);
    Ok(())
}

/// Keeps the computer awake while there are pings, so they go on behind a
/// locked screen. The screen itself may turn off. Windows ties the request
/// to the thread that makes it, so this one never ends.
fn keep_awake(handle: AppHandle) {
    use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
    let mut held = false;
    loop {
        let app = handle.state::<App>();
        let wanted = app.config.lock().unwrap().settings.keep_awake && app.monitors.any_running();
        if wanted != held {
            unsafe { SetThreadExecutionState(if wanted { ES_CONTINUOUS | ES_SYSTEM_REQUIRED } else { ES_CONTINUOUS }) };
            held = wanted;
        }
        thread::sleep(std::time::Duration::from_secs(5));
    }
}

fn sink_for(
    handle: AppHandle,
    book: Arc<Mutex<Book>>,
    timing: Arc<Timing>,
    tray: Arc<Tray>,
    log: Arc<PingLog>,
) -> Sink {
    Arc::new(move |event| {
        let saved = match event {
            Event::Resolved { address, ip } => {
                let _ = handle.emit("resolved", json!({ "address": address, "ip": ip }));
                Ok(())
            }
            Event::Local { address, ip } => {
                log.set_own(&address, &ip);
                let _ = handle.emit("local", json!({ "address": address, "ip": ip }));
                Ok(())
            }
            Event::Line { address, line } => {
                tray.line(&address, &line);
                if let Err(error) = log.write(&address, &line) {
                    let _ = handle.emit("log-error", error.to_string());
                }
                let saved =
                    book.lock().unwrap().line(&address, &line, &today(), max_gap(&timing));
                let _ = handle.emit("line", json!({ "address": address, "line": line }));
                saved
            }
            Event::Incident(mut incident) => {
                let saved = book.lock().unwrap().incident(&mut incident);
                let _ = handle.emit("incident", incident);
                saved
            }
        };
        if let Err(error) = saved {
            let _ = handle.emit("storage-error", error.to_string());
        }
    })
}

/// Runs only the change of route when started with `--detour`, and returns its exit code.
pub fn run_detour() -> Option<i32> {
    net::detour::run_from(&std::env::args().skip(1).collect::<Vec<_>>())
}

/// Runs before the app looks for another copy of itself. Waits for the version
/// this one replaces, or runs the installer, which returns true.
pub fn run_update() -> bool {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if update::install_from(&args) {
        return true;
    }
    update::finish(&args);
    false
}

pub fn run() {
    tauri::Builder::default()
        // Two copies would overwrite each other's files, so focus the first.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_window(app)))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|handle, shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        on_shortcut(handle, shortcut);
                    }
                })
                .build(),
        )
        .setup(|tauri_app| {
            let folder = tauri_app.path().app_config_dir()?;
            std::fs::create_dir_all(&folder)?;
            let config_path = folder.join("config.json");
            let config = storage::load_config(&config_path);
            // Writes the path again, in case the portable file was moved.
            if config.settings.start_with_windows {
                let _ = desktop::start_with_windows(true);
            }
            let book = Arc::new(Mutex::new(Book::load(&folder)));
            let (interval, timeout) = timing_of(&config.settings);
            let timing = Arc::new(Timing::new(interval, timeout));
            let tray = Arc::new(Tray::new());
            let handle = tauri_app.handle().clone();
            let documents = tauri_app.path().document_dir().unwrap_or_else(|_| folder.clone());
            let log = Arc::new(PingLog::new(documents.join("PingGrid").join("Pings")));
            log.configure(config.settings.save_pings, &config.settings.pings_folder);
            let sink = sink_for(handle.clone(), book.clone(), timing.clone(), tray.clone(), log.clone());
            tauri_app.manage(App {
                config_path,
                config: Mutex::new(config),
                book,
                monitors: Monitors::new(sink, timing),
                log,
                import: Mutex::default(),
                tray,
                trace_run: AtomicU64::new(0),
                update: Mutex::default(),
                quitting: AtomicBool::new(false),
                scan_run: AtomicU64::new(0),
                ports_run: AtomicU64::new(0),
                nmap_run: AtomicU64::new(0),
                network_path: folder.join("network.json"),
                shortcuts: Mutex::default(),
                shortcut_errors: Mutex::default(),
            });
            apply_shortcuts(&handle);
            tray::create(&handle, on_tray_menu, show_window)?;
            let awake = handle.clone();
            thread::Builder::new().name("awake".into()).spawn(move || keep_awake(awake))?;
            thread::Builder::new().name("tray".into()).spawn(move || watch_tray(handle))?;
            // Started by Windows: stay in the notification area.
            if !std::env::args().any(|arg| arg == desktop::TRAY_ARG) {
                show_window(tauri_app.handle());
            }
            if tauri_app.state::<App>().config.lock().unwrap().mini.open {
                if let Err(error) = open_mini(tauri_app.handle()) {
                    eprintln!("mini: {error}");
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == MINI {
                if let WindowEvent::Moved(position) = event {
                    let app = window.app_handle().state::<App>();
                    let mut config = app.config.lock().unwrap();
                    (config.mini.x, config.mini.y) = (Some(position.x), Some(position.y));
                }
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                let handle = window.app_handle();
                let app = handle.state::<App>();
                let to_tray = app.config.lock().unwrap().settings.close_to_tray;
                if to_tray && !app.quitting.load(Ordering::SeqCst) {
                    api.prevent_close();
                    hide_window(handle);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            load_config,
            load_incidents,
            load_records,
            save_config,
            start_ping,
            pause_ping,
            close_ping,
            clear_ping,
            set_keep,
            log_place,
            set_log_texts,
            pick_folder,
            show_log,
            clear_history,
            export_data,
            pick_import,
            apply_import,
            set_tray_texts,
            start_trace,
            stop_trace,
            save_report,
            save_pings_report,
            shortcut_errors,
            switch_mini,
            mini_open,
            fit_mini,
            show_main,
            net_networks,
            detour_of,
            detour_add,
            detour_remove,
            net_detect,
            net_scan,
            net_scan_stop,
            net_ports,
            net_ports_stop,
            net_shares,
            net_wake,
            net_open,
            nmap_path,
            nmap_start,
            nmap_stop,
            net_load,
            net_save,
            app_version,
            updated_from,
            update_check,
            update_install
        ])
        .build(tauri::generate_context!())
        .expect("failed to start PingGrid")
        .run(|handle, event| {
            if let RunEvent::Exit = event {
                let app = handle.state::<App>();
                app.monitors.stop_all();
                let gap = max_gap(&app.monitors.timing);
                app.book.lock().unwrap().close_all(now_ms(), gap);
                // Keeps where the mini window was left.
                save_now(&app);
                // Everything is saved: the new version can take over.
                let ready = app.update.lock().unwrap().take();
                if let Some((ready, hidden)) = ready {
                    update::launch(ready, &app_version(handle.clone()), hidden);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_takes_the_request_to_stay_awake() {
        use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
        unsafe {
            assert_ne!(SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED), 0);
            assert_eq!(SetThreadExecutionState(ES_CONTINUOUS), ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
        }
    }

    #[test]
    fn reads_every_global_shortcut_the_settings_offer() {
        // Keep in step with the choices in src/dialogs.ts.
        for text in ["Ctrl+Alt+P", "Ctrl+Alt+K", "Alt+Shift+P", "Ctrl+Alt+N", "Ctrl+Alt+M", "Alt+Shift+M"] {
            assert!(text.parse::<Shortcut>().is_ok(), "{text}");
        }
        assert_ne!("Ctrl+Alt+P".parse::<Shortcut>().unwrap().id(), "Ctrl+Alt+N".parse::<Shortcut>().unwrap().id());
    }
}
