//! Nmap, when the user has it installed: service versions and a guess of
//! the operating system. PingGrid does not ship it; its packet driver
//! (Npcap) may not be given away with other programs.

use std::io::Read;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

use serde::Serialize;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NmapPort {
    pub port: u16,
    pub state: String,
    pub service: String,
    pub version: String,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NmapResult {
    pub ports: Vec<NmapPort>,
    pub os: Option<String>,
    /// Ports Nmap summed up instead of listing, such as "closed (995)".
    pub ignored: Option<String>,
}

/// nmap.exe on the PATH or where its installer puts it.
pub fn find() -> Option<PathBuf> {
    let mut places: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).map(|dir| dir.join("nmap.exe")).collect())
        .unwrap_or_default();
    for variable in ["ProgramFiles(x86)", "ProgramFiles"] {
        if let Some(dir) = std::env::var_os(variable) {
            places.push(PathBuf::from(dir).join("Nmap").join("nmap.exe"));
        }
    }
    places.into_iter().find(|p| p.is_file())
}

/// Reads Nmap's "grepable" output (-oG).
pub fn parse(output: &str) -> NmapResult {
    let mut result = NmapResult::default();
    for line in output.lines().filter(|l| l.starts_with("Host:")) {
        for field in line.split('\t') {
            if let Some(list) = field.strip_prefix("Ports: ") {
                // Entries are "port/state/protocol/owner/service/rpc/version/",
                // joined by ", "; a version may hold ", " itself.
                let mut entries: Vec<String> = Vec::new();
                for piece in list.split(", ") {
                    let starts_entry = piece.split('/').next().is_some_and(|p| p.parse::<u16>().is_ok())
                        && piece.matches('/').count() >= 6;
                    match entries.last_mut() {
                        Some(last) if !starts_entry => {
                            last.push_str(", ");
                            last.push_str(piece);
                        }
                        _ => entries.push(piece.to_string()),
                    }
                }
                for entry in entries {
                    let parts: Vec<&str> = entry.split('/').collect();
                    let Some(port) = parts.first().and_then(|p| p.trim().parse::<u16>().ok()) else { continue };
                    // Nmap writes "/" inside a field as "|".
                    let field = |i: usize| parts.get(i).map(|p| p.replace('|', "/")).unwrap_or_default();
                    if field(2) != "tcp" {
                        continue;
                    }
                    result.ports.push(NmapPort {
                        port,
                        state: field(1),
                        service: field(4),
                        version: super::clean_text(&field(6), 120),
                    });
                }
            } else if let Some(os) = field.strip_prefix("OS: ") {
                result.os = Some(super::clean_text(os, 160));
            } else if let Some(ignored) = field.strip_prefix("Ignored State: ") {
                result.ignored = Some(ignored.trim().to_string());
            }
        }
    }
    result.ports.sort_by_key(|p| p.port);
    result.ports.dedup_by_key(|p| p.port);
    result
}

/// Runs Nmap and waits. Stops it when `keep_going` turns false.
fn run_once(exe: &PathBuf, args: &[&str], keep_going: &dyn Fn() -> bool) -> Result<(String, String), String> {
    let mut child = Command::new(exe)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let out = thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let err = thread::spawn(move || {
        let mut text = String::new();
        let _ = stderr.read_to_string(&mut text);
        text
    });
    loop {
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            break;
        }
        if !keep_going() {
            let _ = child.kill();
            let _ = child.wait();
            return Err("stopped".into());
        }
        thread::sleep(Duration::from_millis(200));
    }
    Ok((out.join().unwrap_or_default(), err.join().unwrap_or_default()))
}

/// Versions of the 1000 usual ports and, when Nmap may, the system.
pub fn scan(exe: &PathBuf, ip: &str, keep_going: &dyn Fn() -> bool) -> Result<NmapResult, String> {
    let with_os = ["-sV", "-O", "--osscan-guess", "-T4", "-Pn", "-oG", "-", ip];
    let (out, err) = run_once(exe, &with_os, keep_going)?;
    let mut result = parse(&out);
    // OS detection needs raw packets; without them Nmap quits early.
    if result.ports.is_empty() && result.ignored.is_none() {
        let plain = ["-sV", "-T4", "-Pn", "-oG", "-", ip];
        let (out, err2) = run_once(exe, &plain, keep_going)?;
        result = parse(&out);
        if result.ports.is_empty() && result.ignored.is_none() {
            let message = if err2.trim().is_empty() { err } else { err2 };
            return Err(super::clean_text(&message, 300));
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_grepable_output() {
        let output = "# Nmap 7.95 scan initiated\n\
            Host: 192.168.0.1 (router.lan)\tStatus: Up\n\
            Host: 192.168.0.1 (router.lan)\tPorts: 22/open/tcp//ssh//OpenSSH 8.4 (protocol 2.0)/, 53/open/tcp//domain//dnsmasq 2.85/, \
            80/open/tcp//http//lighttpd 1.4.59, build x/, 443/filtered/tcp//https///\tIgnored State: closed (996)\t\
            OS: Linux 4.15 - 5.19\tSeq Index: 260\n\
            # Nmap done\n";
        let result = parse(output);
        assert_eq!(result.os.as_deref(), Some("Linux 4.15 - 5.19"));
        assert_eq!(result.ignored.as_deref(), Some("closed (996)"));
        assert_eq!(result.ports.len(), 4);
        assert_eq!(result.ports[0].version, "OpenSSH 8.4 (protocol 2.0)");
        assert_eq!(result.ports[2].version, "lighttpd 1.4.59, build x");
        assert_eq!((result.ports[3].port, result.ports[3].state.as_str()), (443, "filtered"));
    }

    #[test]
    fn reads_nothing_from_errors() {
        assert_eq!(parse("Failed to resolve host\n"), NmapResult::default());
    }
}
