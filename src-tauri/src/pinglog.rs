//! Writes each ping line to a text file, when the user turns it on: one
//! file per address and day, in a folder of the user's choice
//! (Documents\PingGrid\Pings by default):
//!
//! ```text
//! Pings\8.8.8.8\2026-12-22.txt
//! 22/12/2026 14:03:05  Resposta de 8.8.8.8: bytes=32 tempo=12ms TTL=117
//! ```
//!
//! The words come from the interface, in the user's language.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use windows_sys::Win32::Foundation::{FILETIME, SYSTEMTIME};
use windows_sys::Win32::System::Time::{FileTimeToSystemTime, SystemTimeToTzSpecificLocalTime};

use crate::ping::{self, Kind};
use crate::tracker::Line;

/// Local date and time of a line, as written in the file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stamp {
    pub year: u16,
    pub month: u16,
    pub day: u16,
    pub hour: u16,
    pub minute: u16,
    pub second: u16,
}

impl Stamp {
    /// Unix milliseconds in this computer's time zone.
    pub fn local(ms: i64) -> Stamp {
        // FILETIME counts 100 ns steps from 1601.
        let ticks = (ms.max(0) as u64 + 11_644_473_600_000) * 10_000;
        let file = FILETIME { dwLowDateTime: ticks as u32, dwHighDateTime: (ticks >> 32) as u32 };
        unsafe {
            let mut utc: SYSTEMTIME = std::mem::zeroed();
            let mut local: SYSTEMTIME = std::mem::zeroed();
            if FileTimeToSystemTime(&file, &mut utc) == 0 || SystemTimeToTzSpecificLocalTime(std::ptr::null(), &utc, &mut local) == 0 {
                local = utc;
            }
            Stamp {
                year: local.wYear,
                month: local.wMonth,
                day: local.wDay,
                hour: local.wHour,
                minute: local.wMinute,
                second: local.wSecond,
            }
        }
    }

    /// "2026-12-22", the name of a day's file.
    pub fn day_name(&self) -> String {
        format!("{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }

    fn date(&self, day_first: bool) -> String {
        if day_first {
            format!("{:02}/{:02}/{:04}", self.day, self.month, self.year)
        } else {
            self.day_name()
        }
    }

    fn time(&self) -> String {
        format!("{:02}:{:02}:{:02}", self.hour, self.minute, self.second)
    }
}

/// A folder name for an address: Windows forbids some characters.
pub fn folder_name(address: &str) -> String {
    let name: String = address
        .chars()
        .map(|c| if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() { '_' } else { c })
        .collect();
    let name = name.trim().trim_end_matches('.').to_string();
    if name.is_empty() { "_".into() } else { name.chars().take(120).collect() }
}

fn fill(template: &str, values: &[(&str, &str)]) -> String {
    let mut text = template.to_string();
    for (key, value) in values {
        text = text.replace(&format!("{{{key}}}"), value);
    }
    text
}

/// The text of one line, as the pane shows it at full width.
pub fn line_text(texts: &HashMap<String, String>, address: &str, line: &Line) -> String {
    let word = |key: &str| texts.get(key).cloned().unwrap_or_else(|| key.to_string());
    let (base, _) = ping::split_source(address);
    let web = ping::is_web(base);
    let host = ping::host_of(base);
    let port = if web { None } else { ping::split_port(base).1 };
    let from = line.from.as_deref().unwrap_or(host);
    let time = if line.ms < 1 { "<1ms".to_string() } else { format!("={}ms", line.ms) };
    let status = line.status.map(|s| s.to_string()).unwrap_or_default();
    if line.kind == Kind::Ok {
        return match (web, port) {
            (true, _) => fill(&word("logWeb"), &[("host", host), ("status", &status), ("time", &time)]),
            (false, Some(port)) => fill(&word("logPort"), &[("port", &port.to_string()), ("from", from), ("time", &time)]),
            (false, None) => {
                let ttl = line.ttl.map(|t| format!("TTL={t}")).unwrap_or_default();
                fill(&word("logOk"), &[("from", from), ("time", &time), ("ttl", &ttl)]).trim_end().to_string()
            }
        };
    }
    if web && line.kind == Kind::Http {
        return fill(&word("logWebError"), &[("status", &status)]);
    }
    let reason = word(&format!("kind_{}", kind_name(line.kind)));
    if !web && line.from.is_some() && line.kind != Kind::Refused {
        fill(&word("logFailFrom"), &[("from", from), ("reason", &reason)])
    } else {
        reason
    }
}

fn kind_name(kind: Kind) -> &'static str {
    match kind {
        Kind::Ok => "ok",
        Kind::Timeout => "timeout",
        Kind::Net => "net",
        Kind::Host => "host",
        Kind::Ttl => "ttl",
        Kind::Dns => "dns",
        Kind::Refused => "refused",
        Kind::Http => "http",
        Kind::Tls => "tls",
        Kind::Error => "error",
    }
}

struct Open {
    day: String,
    file: File,
}

struct Inner {
    enabled: bool,
    folder: PathBuf,
    texts: HashMap<String, String>,
    open: HashMap<String, Open>,
    /// This computer's address each ping leaves from.
    own: HashMap<String, String>,
    /// A failure was reported; not again until the settings change.
    failed: bool,
}

pub struct PingLog {
    /// Documents\PingGrid\Pings.
    default_folder: PathBuf,
    inner: Mutex<Inner>,
}

impl PingLog {
    pub fn new(default_folder: PathBuf) -> PingLog {
        PingLog {
            inner: Mutex::new(Inner {
                enabled: false,
                folder: default_folder.clone(),
                texts: HashMap::new(),
                open: HashMap::new(),
                own: HashMap::new(),
                failed: false,
            }),
            default_folder,
        }
    }

    pub fn default_folder(&self) -> &Path {
        &self.default_folder
    }

    /// Takes the user's choice. An empty folder means the default one.
    pub fn configure(&self, enabled: bool, folder: &str) {
        let folder = if folder.trim().is_empty() { self.default_folder.clone() } else { PathBuf::from(folder.trim()) };
        let mut inner = self.inner.lock().unwrap();
        if inner.enabled != enabled || inner.folder != folder {
            inner.open.clear();
            inner.failed = false;
        }
        inner.enabled = enabled;
        inner.folder = folder;
    }

    pub fn set_texts(&self, texts: HashMap<String, String>) {
        self.inner.lock().unwrap().texts = texts;
    }

    /// The address of this computer a ping leaves from. Written at the start
    /// of a run, and again in the file when it changes.
    pub fn set_own(&self, address: &str, ip: &str) {
        let mut inner = self.inner.lock().unwrap();
        if inner.own.insert(address.to_string(), ip.to_string()).is_some_and(|old| old != ip) {
            inner.open.remove(address);
        }
    }

    pub fn folder(&self) -> PathBuf {
        self.inner.lock().unwrap().folder.clone()
    }

    pub fn enabled(&self) -> bool {
        self.inner.lock().unwrap().enabled
    }

    /// The folder of an address's files.
    pub fn address_folder(&self, address: &str) -> PathBuf {
        self.folder().join(folder_name(address))
    }

    /// Today's file of an address, whether it exists yet or not.
    pub fn file_for(&self, address: &str, now_ms: i64) -> PathBuf {
        self.address_folder(address).join(format!("{}.txt", Stamp::local(now_ms).day_name()))
    }

    /// Adds a line to its file, when saving is on. An error is returned once,
    /// so a full disk does not raise an error every second.
    pub fn write(&self, address: &str, line: &Line) -> io::Result<()> {
        let mut inner = self.inner.lock().unwrap();
        if !inner.enabled {
            return Ok(());
        }
        let result = Self::append(&mut inner, address, line);
        match result {
            Err(error) if !inner.failed => {
                inner.failed = true;
                Err(error)
            }
            _ => Ok(()),
        }
    }

    fn append(inner: &mut Inner, address: &str, line: &Line) -> io::Result<()> {
        let stamp = Stamp::local(line.ts);
        let day = stamp.day_name();
        let day_first = inner.texts.get("logDayFirst").is_some_and(|v| v == "1");
        let stale = inner.open.get(address).is_none_or(|o| o.day != day);
        if stale {
            let folder = inner.folder.join(folder_name(address));
            fs::create_dir_all(&folder)?;
            let path = folder.join(format!("{day}.txt"));
            let fresh = !path.exists();
            let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
            let own = inner.own.get(address).map_or("?", String::as_str);
            let word = |key: &str| inner.texts.get(key).cloned().unwrap_or_else(|| key.to_string());
            if fresh {
                // A byte order mark keeps accents right in Notepad and Excel.
                file.write_all(b"\xEF\xBB\xBF")?;
                let header = fill(&word("logHeader"), &[("address", address), ("date", &stamp.date(day_first))]);
                writeln!(file, "{header}\r")?;
            }
            writeln!(file, "\r\n{}\r", fill(&word("logStarted"), &[("time", &stamp.time()), ("own", own)]))?;
            inner.open.insert(address.to_string(), Open { day, file });
        }
        let text = line_text(&inner.texts, address, line);
        let date = stamp.date(day_first);
        let open = inner.open.get_mut(address).unwrap();
        let written = writeln!(open.file, "{date} {}  {text}\r", stamp.time());
        if written.is_err() {
            inner.open.remove(address);
        }
        written
    }

    /// Lets go of an address's file, when its pane closes.
    pub fn forget(&self, address: &str) {
        self.inner.lock().unwrap().open.remove(address);
    }

    /// Writes every saved line from a day on ("2026-12-01", or all) as a
    /// table, and returns how many. `names` has the known addresses and what
    /// the user calls each.
    pub fn report(&self, out: &mut impl Write, from: Option<&str>, names: &HashMap<String, String>, words: &ReportWords) -> io::Result<u64> {
        let folder = self.folder();
        let known: HashMap<String, &String> = names.keys().map(|address| (folder_name(address), address)).collect();
        let mut count = 0;
        let header: Vec<String> = words.header.iter().map(|w| cell(w, &words.separator)).collect();
        write!(out, "\u{feff}{}\r\n", header.join(&words.separator))?;
        for place in sorted(&folder)? {
            if !place.is_dir() {
                continue;
            }
            let folder = place.file_name().unwrap_or_default().to_string_lossy().into_owned();
            let address = known.get(&folder).map_or(folder.as_str(), |a| a.as_str());
            let name = names.get(address).filter(|n| !n.is_empty()).map_or(address, String::as_str);
            let (base, _) = ping::split_source(address);
            for path in sorted(&place)? {
                let day = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
                if !is_day(&day) || path.extension().is_none_or(|e| e != "txt") || from.is_some_and(|from| day.as_str() < from) {
                    continue;
                }
                let mut own = String::new();
                let mut reader = BufReader::new(File::open(&path)?);
                let mut raw = Vec::new();
                while reader.read_until(b'\n', &mut raw)? > 0 {
                    let text = String::from_utf8_lossy(&raw).trim().to_string();
                    raw.clear();
                    if text.starts_with(MARK) {
                        own = text.split([' ', ',']).rfind(|w| w.parse::<IpAddr>().is_ok()).unwrap_or_default().to_string();
                        continue;
                    }
                    let Some(saved) = parse_line(&text) else { continue };
                    let ms = saved.ms.map(|ms| ms.to_string()).unwrap_or_default();
                    let result = if saved.ms.is_some() { &words.answered } else { &words.failed };
                    let cells = [saved.date, saved.time, name, base, &own, result, &ms, saved.message];
                    let cells: Vec<String> = cells.iter().map(|c| cell(c, &words.separator)).collect();
                    write!(out, "{}\r\n", cells.join(&words.separator))?;
                    count += 1;
                }
            }
        }
        Ok(count)
    }

    /// Whether there is any day saved from the given one on.
    pub fn has_days(&self, from: Option<&str>) -> bool {
        let days = |place: PathBuf| sorted(&place).unwrap_or_default();
        sorted(&self.folder()).unwrap_or_default().into_iter().filter(|p| p.is_dir()).flat_map(days).any(|path| {
            let day = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
            is_day(&day) && from.is_none_or(|from| day.as_str() >= from)
        })
    }
}

/// How the lines that say when a run began start, in any language.
const MARK: char = '—';

/// The words of a report, in the user's language.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportWords {
    pub header: Vec<String>,
    pub separator: String,
    pub answered: String,
    pub failed: String,
}

fn sorted(folder: &Path) -> io::Result<Vec<PathBuf>> {
    let mut paths: Vec<PathBuf> = fs::read_dir(folder)?.filter_map(|e| e.ok()).map(|e| e.path()).collect();
    paths.sort();
    Ok(paths)
}

fn is_day(name: &str) -> bool {
    name.len() == 10 && name.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() })
}

/// A cell of a table. Text a spreadsheet would run as a formula gets an
/// apostrophe in front.
fn cell(text: &str, separator: &str) -> String {
    let text = if text.starts_with(['=', '+', '-', '@', '\t']) { format!("'{text}") } else { text.to_string() };
    if text.contains(separator) || text.contains(['"', '\n', '\r']) { format!("\"{}\"", text.replace('"', "\"\"")) } else { text }
}

struct Saved<'a> {
    date: &'a str,
    time: &'a str,
    message: &'a str,
    /// The reply time. None is a failure.
    ms: Option<u32>,
}

/// Reads back a line `append` wrote, in any language.
fn parse_line(text: &str) -> Option<Saved<'_>> {
    let (moment, message) = text.split_once("  ")?;
    let (date, time) = moment.split_once(' ')?;
    let is_time = time.len() == 8 && time.bytes().enumerate().all(|(i, b)| if i == 2 || i == 5 { b == b':' } else { b.is_ascii_digit() });
    if !is_time {
        return None;
    }
    let ms = message.split(' ').rev().find_map(|word| {
        let word = word.strip_suffix("ms")?;
        if word.ends_with("<1") { Some(0) } else { word.rsplit_once('=')?.1.parse().ok() }
    });
    Some(Saved { date, time, message, ms })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts() -> HashMap<String, String> {
        [
            ("logOk", "Resposta de {from}: bytes=32 tempo{time} {ttl}"),
            ("logPort", "Porta {port} de {from} aberta: tempo{time}"),
            ("logWeb", "{host} respondeu {status}: tempo{time}"),
            ("logWebError", "O site respondeu {status}"),
            ("logFailFrom", "Resposta de {from}: {reason}"),
            ("kind_timeout", "Esgotado o tempo limite do pedido."),
            ("kind_host", "Host de destino inacessível."),
            ("logHeader", "PingGrid · ping {address} · {date}"),
            ("logStarted", "— começou às {time}, do seu IP {own} —"),
            ("logDayFirst", "1"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
    }

    fn line(kind: Kind, from: Option<&str>, ms: u32) -> Line {
        Line { ts: 1_766_412_185_000, kind, from: from.map(str::to_string), ms, ttl: Some(117), status: None }
    }

    #[test]
    fn writes_lines_like_ping_does() {
        let texts = texts();
        assert_eq!(line_text(&texts, "8.8.8.8", &line(Kind::Ok, Some("8.8.8.8"), 12)), "Resposta de 8.8.8.8: bytes=32 tempo=12ms TTL=117");
        assert_eq!(line_text(&texts, "8.8.8.8 via 192.168.7.10", &line(Kind::Ok, Some("8.8.8.8"), 0)), "Resposta de 8.8.8.8: bytes=32 tempo<1ms TTL=117");
        assert_eq!(line_text(&texts, "server:3389", &line(Kind::Ok, Some("10.0.0.5"), 3)), "Porta 3389 de 10.0.0.5 aberta: tempo=3ms");
        assert_eq!(line_text(&texts, "8.8.8.8", &line(Kind::Timeout, None, 0)), "Esgotado o tempo limite do pedido.");
        assert_eq!(line_text(&texts, "8.8.8.8", &line(Kind::Host, Some("192.168.0.1"), 0)), "Resposta de 192.168.0.1: Host de destino inacessível.");
    }

    #[test]
    fn names_folders_windows_accepts() {
        assert_eq!(folder_name("8.8.8.8 via 192.168.7.10"), "8.8.8.8 via 192.168.7.10");
        assert_eq!(folder_name("https://site.com/a?b"), "https___site.com_a_b");
        assert_eq!(folder_name("fe80::1"), "fe80__1");
    }

    #[test]
    fn saves_a_file_per_address_and_day_only_when_on() {
        let folder = std::env::temp_dir().join(format!("pinggrid-log-{}", std::process::id()));
        let log = PingLog::new(folder.clone());
        log.set_texts(texts());
        log.write("8.8.8.8", &line(Kind::Ok, Some("8.8.8.8"), 12)).unwrap();
        assert!(!folder.exists());
        log.configure(true, "");
        log.write("8.8.8.8", &line(Kind::Ok, Some("8.8.8.8"), 12)).unwrap();
        log.write("8.8.8.8", &line(Kind::Timeout, None, 0)).unwrap();
        let day = Stamp::local(1_766_412_185_000);
        let file = folder.join("8.8.8.8").join(format!("{}.txt", day.day_name()));
        let text = fs::read_to_string(&file).unwrap();
        assert!(text.starts_with("\u{feff}PingGrid · ping 8.8.8.8 · "), "{text}");
        assert!(text.contains(&format!("{}  Resposta de 8.8.8.8: bytes=32 tempo=12ms TTL=117", day.time())));
        assert!(text.contains("Esgotado o tempo limite do pedido."));
        assert_eq!(text.lines().filter(|l| l.contains(&day.time())).count(), 3);

        // The same files as a table, with the address each run left from.
        log.set_own("8.8.8.8", "192.168.0.10");
        log.forget("8.8.8.8");
        log.write("8.8.8.8", &line(Kind::Ok, Some("8.8.8.8"), 0)).unwrap();
        let words = ReportWords {
            header: ["Data", "Hora", "Nome", "Endereço", "Seu IP", "Resultado", "ms", "Mensagem"].map(String::from).to_vec(),
            separator: ";".into(),
            answered: "Respondeu".into(),
            failed: "Falhou".into(),
        };
        let names = HashMap::from([("8.8.8.8".to_string(), "=Google".to_string())]);
        let mut out = Vec::new();
        assert!(log.has_days(Some(&day.day_name())));
        assert!(!log.has_days(Some("2999-01-01")));
        assert_eq!(log.report(&mut out, None, &names, &words).unwrap(), 3);
        let table = String::from_utf8(out).unwrap();
        let rows: Vec<&str> = table.lines().collect();
        assert_eq!(rows.len(), 4);
        assert!(rows[1].ends_with(";'=Google;8.8.8.8;;Respondeu;12;Resposta de 8.8.8.8: bytes=32 tempo=12ms TTL=117"), "{}", rows[1]);
        assert!(rows[2].ends_with(";Falhou;;Esgotado o tempo limite do pedido."), "{}", rows[2]);
        assert!(rows[3].contains(";192.168.0.10;Respondeu;0;"), "{}", rows[3]);
        fs::remove_dir_all(&folder).unwrap();
    }
}
