//! Files in the app data folder: `config.json` and the history logs.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Target {
    pub id: String,
    pub name: String,
    pub address: String,
    /// Empty when the address is in no group.
    #[serde(default)]
    pub group: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// `pt` or `en`. Empty means "follow the system".
    pub language: String,
    /// Background of the panes. The interface knows the names.
    pub color: String,
    /// Size of the ping text. The interface knows the names.
    pub text_size: String,
    pub interval_ms: u64,
    pub timeout_ms: u32,
    /// Failures in a row before the user is alerted.
    pub alert_after: u32,
    pub sound: bool,
    pub notify: bool,
    pub reopen: bool,
    /// The list of saved addresses is collapsed to give the panes more room.
    pub side_hidden: bool,
    /// Groups of saved addresses shown closed.
    pub closed_groups: Vec<String>,
    /// Replies slower than this, on average, mark the address as slow. 0 is off.
    pub slow_ms: u32,
    pub start_with_windows: bool,
    /// Closing the window keeps the pings going from the notification area.
    pub close_to_tray: bool,
    /// The user was told once that closing keeps the app in the tray.
    pub tray_hint_shown: bool,
    /// Lost share of the latest pings, in percent, that raises an alert. 0 is off.
    pub loss_percent: u32,
    /// Addresses whose alerts are off until a time, in Unix milliseconds.
    pub muted: HashMap<String, i64>,
    /// Shortcuts that work in any program, such as "Ctrl+Alt+P". Empty is off.
    pub global_show: String,
    pub global_mini: String,
    /// Write every ping line to a text file.
    pub save_pings: bool,
    /// Where those files go. Empty is Documents\PingGrid\Pings.
    pub pings_folder: String,
    /// Keep the computer from sleeping by itself while there are pings.
    pub keep_awake: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            language: String::new(),
            color: "black".into(),
            text_size: "normal".into(),
            interval_ms: 1000,
            timeout_ms: 4000,
            alert_after: 1,
            sound: true,
            notify: true,
            reopen: true,
            side_hidden: false,
            closed_groups: Vec::new(),
            slow_ms: 300,
            start_with_windows: false,
            close_to_tray: true,
            tray_hint_shown: false,
            loss_percent: 10,
            muted: HashMap::new(),
            global_show: "Ctrl+Alt+P".into(),
            global_mini: "Ctrl+Alt+N".into(),
            save_pings: false,
            pings_folder: String::new(),
            keep_awake: true,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    pub targets: Vec<Target>,
    /// Addresses that were open, in order.
    pub open: Vec<String>,
    pub settings: Settings,
    /// Kept by the app, not the interface: the small always-on-top window.
    pub mini: Mini,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Mini {
    pub open: bool,
    /// Where the user left it, in screen pixels.
    pub x: Option<i32>,
    pub y: Option<i32>,
}

/// Replaces a file in one step, so a crash never leaves it half written.
pub fn write_atomic(path: &Path, content: &[u8]) -> io::Result<()> {
    let temp = path.with_extension("tmp");
    let mut file = fs::File::create(&temp)?;
    file.write_all(content)?;
    file.sync_all()?;
    drop(file);
    fs::rename(temp, path)
}

pub fn load_config(path: &Path) -> Config {
    let Ok(text) = fs::read_to_string(path) else { return Config::default() };
    // Notepad may add a byte order mark when the file is edited by hand.
    serde_json::from_str(text.trim_start_matches('\u{feff}')).unwrap_or_else(|_| {
        // Keep the unreadable file so saved addresses can be recovered by hand.
        let _ = fs::rename(path, path.with_extension("broken.json"));
        Config::default()
    })
}

pub fn save_config(path: &Path, config: &Config) -> io::Result<()> {
    write_atomic(path, &serde_json::to_vec_pretty(config)?)
}

pub trait Entry: Serialize + DeserializeOwned {
    /// The oldest entries beyond this many are dropped.
    const MAX: usize;
    fn id(&self) -> &str;
    fn started_at(&self) -> i64;
    /// Adjusts an entry that comes from a file instead of the running app.
    fn restore(&mut self) {}
}

/// Entries kept in memory and in a file with one JSON object per line. Saving
/// an entry again appends a line; the last line for an id wins.
pub struct Log<T> {
    path: PathBuf,
    items: Vec<T>,
    lines: usize,
}

impl<T: Entry> Log<T> {
    pub fn load(path: PathBuf) -> Self {
        let text = fs::read_to_string(&path).unwrap_or_default();
        let mut log = Log { path, items: Vec::new(), lines: 0 };
        let mut places = HashMap::new();
        for mut item in text.lines().filter_map(|l| serde_json::from_str::<T>(l).ok()) {
            item.restore();
            match places.get(item.id()) {
                Some(&place) => log.items[place] = item,
                None => {
                    places.insert(item.id().to_owned(), log.items.len());
                    log.items.push(item);
                }
            }
        }
        if !text.is_empty() {
            let _ = log.rewrite();
        }
        log
    }

    pub fn items(&self) -> &[T] {
        &self.items
    }

    /// Adds or replaces an entry in memory, and in the file if `save` is set.
    pub fn put(&mut self, item: T, save: bool) -> io::Result<()> {
        let line = if save { serde_json::to_string(&item)? } else { String::new() };
        match self.items.iter_mut().rev().find(|i| i.id() == item.id()) {
            Some(existing) => *existing = item,
            None => self.items.push(item),
        }
        if self.items.len() > T::MAX {
            self.items.remove(0);
        }
        if !save {
            return Ok(());
        }
        if self.lines > self.items.len() * 2 + 2000 {
            return self.rewrite();
        }
        let mut file = OpenOptions::new().create(true).append(true).open(&self.path)?;
        writeln!(file, "{line}")?;
        self.lines += 1;
        Ok(())
    }

    /// Adds entries from another computer. The ones already here stay as they are.
    pub fn merge(&mut self, others: Vec<T>) -> io::Result<()> {
        for mut item in others {
            if !self.items.iter().any(|i| i.id() == item.id()) {
                item.restore();
                self.items.push(item);
            }
        }
        self.items.sort_by_key(T::started_at);
        let excess = self.items.len().saturating_sub(T::MAX);
        self.items.drain(..excess);
        self.rewrite()
    }

    pub fn retain(&mut self, keep: impl FnMut(&T) -> bool) -> io::Result<()> {
        self.items.retain(keep);
        self.rewrite()
    }

    fn rewrite(&mut self) -> io::Result<()> {
        let mut out = Vec::new();
        for item in &self.items {
            serde_json::to_writer(&mut out, item)?;
            out.push(b'\n');
        }
        write_atomic(&self.path, &out)?;
        self.lines = self.items.len();
        Ok(())
    }
}

#[cfg(test)]
pub fn test_folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("pinggrid-test-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracker::{Incident, State};

    /// The format version 1.0.0 wrote, without `run`.
    fn incident(id: &str, state: &str, lost: u32, started_at: i64) -> Incident {
        serde_json::from_str(&format!(
            r#"{{"id":"{id}","address":"10.0.0.1","name":"","startedAt":{started_at},
                "endedAt":null,"lost":{lost},"kind":"timeout","state":"{state}","excerpt":[]}}"#
        ))
        .unwrap()
    }

    #[test]
    fn config_round_trips() {
        let path = test_folder("config").join("config.json");
        let mut config = Config::default();
        config.targets.push(Target {
            id: "a".into(),
            name: "Impressora recepção".into(),
            address: "10.0.0.9".into(),
            group: "Recepção".into(),
        });
        config.open.push("10.0.0.9".into());
        save_config(&path, &config).unwrap();
        save_config(&path, &config).unwrap();
        assert_eq!(load_config(&path), config);
    }

    #[test]
    fn missing_fields_use_defaults_and_broken_files_are_kept() {
        let path = test_folder("broken").join("config.json");
        fs::write(&path, r#"{"settings":{"language":"en"}}"#).unwrap();
        let settings = load_config(&path).settings;
        assert_eq!((settings.interval_ms, settings.color.as_str()), (1000, "black"));
        fs::write(&path, "{oops").unwrap();
        assert_eq!(load_config(&path), Config::default());
        assert!(path.with_extension("broken.json").exists());
    }

    #[test]
    fn a_log_survives_a_restart() {
        let path = test_folder("log").join("history.jsonl");
        let mut log = Log::load(path.clone());
        log.put(incident("a", "active", 1, 1), true).unwrap();
        log.put(incident("a", "active", 2, 1), false).unwrap();
        log.put(incident("a", "recovered", 3, 1), true).unwrap();
        log.put(incident("b", "active", 1, 2), true).unwrap();
        let mut again = Log::<Incident>::load(path.clone());
        let seen: Vec<_> = again.items().iter().map(|i| (i.id.as_str(), i.state, i.lost)).collect();
        assert_eq!(seen, [("a", State::Recovered, 3), ("b", State::Interrupted, 1)]);

        again.retain(|i| i.id == "b").unwrap();
        assert_eq!(Log::<Incident>::load(path).items().len(), 1);
    }

    #[test]
    fn saving_the_same_entry_forever_does_not_grow_the_file() {
        let path = test_folder("compact").join("history.jsonl");
        let mut log = Log::load(path.clone());
        for lost in 1..5000 {
            log.put(incident("a", "active", lost, 1), true).unwrap();
        }
        assert!(fs::read_to_string(&path).unwrap().lines().count() < 2100);
        assert_eq!(Log::<Incident>::load(path).items()[0].lost, 4999);
    }

    #[test]
    fn merging_keeps_what_is_here_and_sorts() {
        let path = test_folder("merge").join("history.jsonl");
        let mut log = Log::load(path.clone());
        log.put(incident("b", "recovered", 7, 20), true).unwrap();
        log.merge(vec![incident("b", "recovered", 1, 20), incident("a", "active", 2, 10)]).unwrap();
        let again = Log::<Incident>::load(path);
        let seen: Vec<_> = again.items().iter().map(|i| (i.id.as_str(), i.lost, i.state)).collect();
        assert_eq!(seen, [("a", 2, State::Interrupted), ("b", 7, State::Recovered)]);
    }
}
