//! The icon in the notification area: a live preview of every ping, a dot on
//! the icon with the worst state, and actions that work without the window.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use serde::Serialize;

use tauri::image::Image;
use tauri::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Wry};

use crate::ping::Kind;
use crate::tracker::Line;

pub const TRAY_ID: &str = "main";
const MAX_ROWS: usize = 12;
/// Replies averaged to decide that an address is slow. The interface uses
/// the same rule.
const SLOW_WINDOW: usize = 5;
const SLOW_MIN: usize = 3;
/// Windows cuts longer tooltips.
const TOOLTIP_MAX: usize = 120;

#[derive(Default)]
struct Live {
    last: Option<u32>,
    failing_since: Option<i64>,
    recent: VecDeque<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Health {
    Idle,
    Ok,
    Slow,
    Fail,
}

/// One open ping, as the app knows it.
pub struct Open {
    pub address: String,
    pub name: String,
    pub running: bool,
}

struct Row {
    address: String,
    text: String,
    health: Option<Health>,
    mini: MiniRow,
}

/// One line of the mini window.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct MiniRow {
    pub address: String,
    pub name: String,
    /// ok, slow, fail, paused or wait, as the panes name them.
    pub state: &'static str,
    /// The reply time, or how long it has failed.
    pub value: String,
}

/// What the menu on screen was built from. Only the refresh thread has it.
pub struct Built {
    key: String,
    rows: Vec<MenuItem<Wry>>,
    texts: Vec<String>,
    toggle: MenuItem<Wry>,
    toggle_text: String,
    health: Health,
    tooltip: String,
}

pub struct Tray {
    texts: Mutex<HashMap<String, String>>,
    live: Mutex<HashMap<String, Live>>,
    icons: Mutex<HashMap<Health, Image<'static>>>,
}

fn fill(template: &str, values: &[(&str, String)]) -> String {
    values.iter().fold(template.to_owned(), |text, (name, value)| text.replace(&format!("{{{name}}}"), value))
}

fn ms_text(ms: u32) -> String {
    if ms < 1 { "<1 ms".into() } else { format!("{ms} ms") }
}

impl Tray {
    pub fn new() -> Self {
        Tray { texts: Mutex::default(), live: Mutex::default(), icons: Mutex::default() }
    }

    /// The interface sends its words, so the menu speaks the same language.
    pub fn set_texts(&self, texts: HashMap<String, String>) {
        *self.texts.lock().unwrap() = texts;
    }

    pub fn line(&self, address: &str, line: &Line) {
        let mut live = self.live.lock().unwrap();
        let entry = live.entry(address.to_owned()).or_default();
        if line.kind == Kind::Ok {
            entry.last = Some(line.ms);
            entry.failing_since = None;
            if entry.recent.len() == SLOW_WINDOW {
                entry.recent.pop_front();
            }
            entry.recent.push_back(line.ms);
        } else {
            entry.last = None;
            entry.recent.clear();
            entry.failing_since.get_or_insert(line.ts);
        }
    }

    /// Starts over for an address that was cleared, paused or closed.
    pub fn forget(&self, address: &str) {
        self.live.lock().unwrap().remove(address);
    }

    fn duration(&self, texts: &HashMap<String, String>, ms: i64) -> String {
        let seconds = (ms / 1000).max(0);
        let word = |key: &str| texts.get(key).cloned().unwrap_or_default();
        match seconds {
            0..60 => fill(&word("durS"), &[("n", seconds.to_string())]),
            60..3600 => fill(&word("durM"), &[("n", (seconds / 60).to_string())]),
            _ => fill(&word("durH"), &[("h", (seconds / 3600).to_string()), ("m", format!("{:02}", seconds / 60 % 60))]),
        }
    }

    fn row(&self, texts: &HashMap<String, String>, open: &Open, slow_ms: u32, now: i64) -> Row {
        let word = |key: &str| texts.get(key).cloned().unwrap_or_else(|| key.to_owned());
        let name = ("name", open.name.clone());
        let live = self.live.lock().unwrap();
        let state = live.get(&open.address);
        let (mark, key, value, health, mini_state) = if !open.running {
            ("‖", "rowPaused", String::new(), None, "paused")
        } else if let Some(since) = state.and_then(|s| s.failing_since) {
            ("✕", "rowFail", self.duration(texts, now - since), Some(Health::Fail), "fail")
        } else if let Some(state) = state.filter(|s| s.last.is_some()) {
            let average = state.recent.iter().sum::<u32>() / state.recent.len().max(1) as u32;
            if slow_ms > 0 && state.recent.len() >= SLOW_MIN && average > slow_ms {
                ("▲", "rowSlow", ms_text(average), Some(Health::Slow), "slow")
            } else {
                ("●", "rowOk", ms_text(state.last.unwrap()), Some(Health::Ok), "ok")
            }
        } else {
            ("○", "rowWaiting", String::new(), Some(Health::Ok), "wait")
        };
        let text = fill(&word(key), &[name, ("ms", value.clone()), ("time", value.clone())]);
        let mini = MiniRow { address: open.address.clone(), name: open.name.clone(), state: mini_state, value };
        Row { address: open.address.clone(), text: format!("{mark}   {text}"), health, mini }
    }

    /// The lines of the mini window, in the order of the panes.
    pub fn mini(&self, open: &[Open], slow_ms: u32, now: i64) -> Vec<MiniRow> {
        let texts = self.texts.lock().unwrap().clone();
        open.iter().map(|o| self.row(&texts, o, slow_ms, now).mini).collect()
    }

    fn icon(&self, app: &AppHandle, health: Health) -> Option<Image<'static>> {
        let mut icons = self.icons.lock().unwrap();
        if let Some(icon) = icons.get(&health) {
            return Some(icon.clone());
        }
        let base = app.default_window_icon()?;
        let icon = with_dot(base, health);
        icons.insert(health, icon.clone());
        Some(icon)
    }

    /// Brings the icon, its tooltip and its menu up to date.
    pub fn refresh(
        &self,
        app: &AppHandle,
        built: &mut Option<Built>,
        open: &[Open],
        slow_ms: u32,
        any_running: bool,
        now: i64,
    ) -> tauri::Result<()> {
        let Some(tray) = app.tray_by_id(TRAY_ID) else { return Ok(()) };
        let texts = self.texts.lock().unwrap().clone();
        if texts.is_empty() {
            return Ok(());
        }
        let word = |key: &str| texts.get(key).cloned().unwrap_or_else(|| key.to_owned());
        let rows: Vec<Row> = open.iter().map(|o| self.row(&texts, o, slow_ms, now)).collect();
        let count = |health| rows.iter().filter(|r| r.health == Some(health)).count();
        let health = rows.iter().filter_map(|r| r.health).max().unwrap_or(Health::Idle);
        let tooltip = if rows.is_empty() {
            word("tipNone")
        } else {
            let paused = rows.iter().filter(|r| r.health.is_none()).count();
            let counts = [("ok", count(Health::Ok)), ("slow", count(Health::Slow)), ("fail", count(Health::Fail)), ("paused", paused)];
            fill(&word("tipSummary"), &counts.map(|(name, n)| (name, n.to_string())))
        };
        let tooltip: String = format!("PingGrid\n{tooltip}").chars().take(TOOLTIP_MAX).collect();
        let toggle_text = word(if any_running || open.is_empty() { "trayPauseAll" } else { "trayResumeAll" });
        let shown = &rows[..rows.len().min(MAX_ROWS)];
        let key = format!(
            "{}|{}|{}",
            texts.get("trayOpen").map_or("", String::as_str),
            rows.len(),
            shown.iter().map(|r| r.address.as_str()).collect::<Vec<_>>().join("\n"),
        );

        if built.as_ref().is_none_or(|b| b.key != key) {
            let item = |id: &str, text: &str, enabled: bool| MenuItem::with_id(app, id, text, enabled, None::<&str>);
            let open_item = item("open", &word("trayOpen"), true)?;
            let rows_items =
                shown.iter().map(|r| item(&format!("row:{}", r.address), &r.text, true)).collect::<tauri::Result<Vec<_>>>()?;
            let extra = match rows.len() {
                0 => Some(item("none", &word("trayNone"), false)?),
                n if n > MAX_ROWS => Some(item("more", &fill(&word("trayMore"), &[("n", (n - MAX_ROWS).to_string())]), false)?),
                _ => None,
            };
            let toggle = item("toggle", &toggle_text, !open.is_empty())?;
            let mini = item("mini", &word("trayMini"), true)?;
            let settings = item("settings", &word("traySettings"), true)?;
            let quit = item("quit", &word("trayQuit"), true)?;
            let separators = [
                PredefinedMenuItem::separator(app)?,
                PredefinedMenuItem::separator(app)?,
                PredefinedMenuItem::separator(app)?,
            ];
            let mut items: Vec<&dyn IsMenuItem<Wry>> = vec![&open_item, &separators[0]];
            items.extend(rows_items.iter().map(|i| i as &dyn IsMenuItem<Wry>));
            if let Some(extra) = &extra {
                items.push(extra);
            }
            items.extend([&separators[1] as &dyn IsMenuItem<Wry>, &toggle, &mini, &settings, &separators[2], &quit]);
            tray.set_menu(Some(Menu::with_items(app, &items)?))?;
            *built = Some(Built {
                key,
                texts: shown.iter().map(|r| r.text.clone()).collect(),
                rows: rows_items,
                toggle,
                toggle_text: toggle_text.clone(),
                health: Health::Idle,
                tooltip: String::new(),
            });
        }

        let built = built.as_mut().unwrap();
        for ((item, old), row) in built.rows.iter().zip(built.texts.iter_mut()).zip(shown) {
            if *old != row.text {
                item.set_text(&row.text)?;
                *old = row.text.clone();
            }
        }
        if built.toggle_text != toggle_text {
            built.toggle.set_text(&toggle_text)?;
            built.toggle.set_enabled(!open.is_empty())?;
            built.toggle_text = toggle_text;
        }
        if built.tooltip != tooltip {
            tray.set_tooltip(Some(&tooltip))?;
            built.tooltip = tooltip;
        }
        if built.health != health {
            tray.set_icon(self.icon(app, health))?;
            built.health = health;
        }
        Ok(())
    }
}

/// Draws a status dot with a light ring on the lower right of the icon.
fn with_dot(base: &Image<'_>, health: Health) -> Image<'static> {
    let (width, height) = (base.width(), base.height());
    let mut rgba = base.rgba().to_vec();
    let color = match health {
        Health::Idle => return Image::new_owned(rgba, width, height),
        Health::Ok => [22u8, 163, 92],
        Health::Slow => [232, 163, 23],
        Health::Fail => [226, 40, 58],
    };
    let size = width.min(height) as f32;
    let (cx, cy) = (width as f32 - size * 0.27, height as f32 - size * 0.27);
    let (outer, inner) = (size * 0.27, size * 0.2);
    for y in 0..height {
        for x in 0..width {
            let distance = ((x as f32 + 0.5 - cx).powi(2) + (y as f32 + 0.5 - cy).powi(2)).sqrt();
            let ring = (outer - distance + 0.5).clamp(0.0, 1.0);
            if ring == 0.0 {
                continue;
            }
            let core = (inner - distance + 0.5).clamp(0.0, 1.0);
            let i = ((y * width + x) * 4) as usize;
            for c in 0..3 {
                let paint = 255.0 * (1.0 - core) + f32::from(color[c]) * core;
                rgba[i + c] = (f32::from(rgba[i + c]) * (1.0 - ring) + paint * ring) as u8;
            }
            rgba[i + 3] = (f32::from(rgba[i + 3]) * (1.0 - ring) + 255.0 * ring) as u8;
        }
    }
    Image::new_owned(rgba, width, height)
}

/// Puts the icon in the notification area. Left click opens the window; the
/// menu, on right click, is filled in by `Tray::refresh`.
pub fn create(app: &AppHandle, on_menu: fn(&AppHandle, &str), on_click: fn(&AppHandle)) -> tauri::Result<()> {
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("PingGrid")
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| on_menu(app, event.id().as_ref()))
        .on_tray_icon_event(move |tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                on_click(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(ts: i64, kind: Kind, ms: u32) -> Line {
        Line { ts, kind, from: None, ms, ttl: None, status: None }
    }

    fn texts() -> HashMap<String, String> {
        [
            ("rowOk", "{name} {ms}"),
            ("rowSlow", "{name} slow {ms}"),
            ("rowFail", "{name} down {time}"),
            ("rowPaused", "{name} paused"),
            ("rowWaiting", "{name} waiting"),
            ("durS", "{n} s"),
            ("durM", "{n} min"),
            ("durH", "{h} h {m} min"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect()
    }

    fn open(address: &str, running: bool) -> Open {
        Open { address: address.into(), name: "Server".into(), running }
    }

    #[test]
    fn describes_each_state() {
        let tray = Tray::new();
        let texts = texts();
        let row = |o: &Open| tray.row(&texts, o, 100, 200_000);
        assert_eq!(row(&open("a", true)).text, "○   Server waiting");
        assert_eq!(row(&open("a", false)).text, "‖   Server paused");
        tray.line("a", &line(1, Kind::Ok, 12));
        assert_eq!((row(&open("a", true)).text, row(&open("a", true)).health), ("●   Server 12 ms".into(), Some(Health::Ok)));
        for ts in 2..5 {
            tray.line("a", &line(ts, Kind::Ok, 400));
        }
        assert_eq!(row(&open("a", true)).text, "▲   Server slow 303 ms");
        tray.line("a", &line(80_000, Kind::Timeout, 0));
        tray.line("a", &line(81_000, Kind::Timeout, 0));
        assert_eq!(row(&open("a", true)).text, "✕   Server down 2 min");
        tray.line("a", &line(82_000, Kind::Ok, 0));
        assert_eq!(row(&open("a", true)).text, "●   Server <1 ms");
    }

    #[test]
    fn dot_keeps_the_size_and_paints_the_corner() {
        let base = Image::new_owned(vec![0; 32 * 32 * 4], 32, 32);
        let icon = with_dot(&base, Health::Fail);
        assert_eq!((icon.width(), icon.height()), (32, 32));
        let at = |x: u32, y: u32| &icon.rgba()[((y * 32 + x) * 4) as usize..][..4];
        assert_eq!(at(0, 0), [0, 0, 0, 0]);
        assert_eq!(at(23, 23), [226, 40, 58, 255]);
    }
}
