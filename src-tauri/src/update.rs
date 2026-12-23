//! Updates PingGrid from its releases on GitHub, when it opens or when the user asks.
//!
//! An installed copy runs the new installer in silence. The portable file has
//! no installer, so it takes the place of itself: Windows lets a running
//! program be renamed, just not deleted. Both open the new version at the end.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Deserialize;
use windows_sys::Win32::Foundation::CloseHandle;
use windows_sys::Win32::Security::Cryptography::{BCryptHash, BCRYPT_SHA256_ALG_HANDLE};
use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};

use crate::desktop::TRAY_ARG;
use crate::ping::Kind;
use crate::web;

const LATEST: &str = "https://api.github.com/repos/CarllosEduardo07/pinggrid/releases/latest";
/// Files from anywhere else are refused.
const FILES: &str = "https://github.com/CarllosEduardo07/pinggrid/releases/download/";
const TIMEOUT_MS: u32 = 15_000;
const MAX_ANSWER: usize = 1024 * 1024;
const MAX_FILE: usize = 100 * 1024 * 1024;
/// Tells the new version which process to wait for before it opens.
const UPDATED_ARG: &str = "--updated";
/// Tells a copy of the app to run the installer.
const INSTALL_ARG: &str = "--install";
const SETUP: &str = "PingGrid-setup.exe";
const HELPER: &str = "PingGrid-helper.exe";
const WAIT_MS: u32 = 15_000;

#[derive(Deserialize)]
struct Asset {
    name: String,
    size: usize,
    /// "sha256:…", worked out by GitHub when the file was sent.
    digest: Option<String>,
    browser_download_url: String,
}

#[derive(Deserialize)]
pub struct Release {
    tag_name: String,
    assets: Vec<Asset>,
}

impl Release {
    pub fn version(&self) -> &str {
        self.tag_name.trim_start_matches('v')
    }
}

/// What is left to do once the app has saved everything and is closing.
pub enum Ready {
    Installer(PathBuf),
    /// The new file is already in place.
    Portable,
}

/// Where the releases are. Test builds can use another server.
fn addresses() -> (String, String) {
    #[cfg(debug_assertions)]
    if let Ok(server) = std::env::var("PINGGRID_UPDATE_SERVER") {
        return (format!("{server}/latest"), format!("{server}/"));
    }
    (LATEST.into(), FILES.into())
}

fn numbers(version: &str) -> Option<Vec<u32>> {
    let parts: Vec<u32> = version.split('.').map(|n| n.parse().ok()).collect::<Option<_>>()?;
    (parts.len() == 3).then_some(parts)
}

/// Whether `latest` is above `current`. Anything unreadable is not.
pub fn newer(latest: &str, current: &str) -> bool {
    matches!((numbers(latest), numbers(current)), (Some(a), Some(b)) if a > b)
}

/// The errors are words the interface knows: "offline", "missing", "busy",
/// "damaged", "readonly" and "failed".
fn read(url: &str, max: usize, on_bytes: &mut dyn FnMut(usize)) -> Result<Vec<u8>, &'static str> {
    web::download(url, TIMEOUT_MS, max, on_bytes).map_err(|reply| match (reply.kind, reply.status) {
        (Kind::Http, Some(404)) => "missing",
        // GitHub answers a limited number of questions per hour.
        (Kind::Http, Some(403 | 429)) => "busy",
        (Kind::Http | Kind::Error, _) => "failed",
        _ => "offline",
    })
}

pub fn latest() -> Result<Release, &'static str> {
    let body = read(&addresses().0, MAX_ANSWER, &mut |_| {})?;
    serde_json::from_slice(&body).map_err(|_| "failed")
}

fn sha256(data: &[u8]) -> Option<String> {
    let mut hash = [0u8; 32];
    let length = u32::try_from(data.len()).ok()?;
    let status =
        unsafe { BCryptHash(BCRYPT_SHA256_ALG_HANDLE, std::ptr::null(), 0, data.as_ptr(), length, hash.as_mut_ptr(), 32) };
    (status == 0).then(|| hash.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Whether the file is exactly the one GitHub has. No digest, no trust.
fn intact(data: &[u8], asset: &Asset) -> bool {
    let expected = asset.digest.as_deref().and_then(|d| d.strip_prefix("sha256:"));
    data.len() == asset.size && expected.is_some() && sha256(data).as_deref() == expected
}

/// The installer leaves its uninstaller beside the app; the portable has none.
fn installed(exe: &Path) -> bool {
    exe.with_file_name("uninstall.exe").exists()
}

fn pick(release: &Release, installed: bool) -> Option<&Asset> {
    let ending = if installed { "_x64-setup.exe" } else { "-portatil.exe" };
    release.assets.iter().find(|asset| asset.name.ends_with(ending))
}

fn beside(exe: &Path, ending: &str) -> PathBuf {
    let mut name = exe.file_name().unwrap_or_default().to_os_string();
    name.push(ending);
    exe.with_file_name(name)
}

fn old_file(exe: &Path) -> PathBuf {
    beside(exe, ".pinggrid-old")
}

fn installer_folder() -> PathBuf {
    std::env::temp_dir().join("PingGrid-update")
}

/// Puts the new program where this one is, under the same name.
fn swap(exe: &Path, data: &[u8]) -> io::Result<()> {
    let new = beside(exe, ".pinggrid-new");
    let old = old_file(exe);
    let swapped = fs::write(&new, data).and_then(|()| fs::rename(exe, &old)).and_then(|()| {
        fs::rename(&new, exe).inspect_err(|_| {
            let _ = fs::rename(&old, exe);
        })
    });
    if swapped.is_err() {
        let _ = fs::remove_file(&new);
    }
    swapped
}

/// Downloads and checks a release. `on_percent` hears each new percentage.
pub fn prepare(release: &Release, on_percent: &dyn Fn(usize)) -> Result<Ready, &'static str> {
    let exe = std::env::current_exe().map_err(|_| "failed")?;
    let installed = installed(&exe);
    let asset = pick(release, installed).ok_or("missing")?;
    if !asset.browser_download_url.starts_with(&addresses().1) || asset.size == 0 || asset.size > MAX_FILE {
        return Err("failed");
    }
    let mut last = usize::MAX;
    let data = read(&asset.browser_download_url, asset.size + 1, &mut |bytes| {
        let percent = (bytes * 100 / asset.size).min(100);
        if percent != last {
            last = percent;
            on_percent(percent);
        }
    })?;
    if !intact(&data, asset) {
        return Err("damaged");
    }
    if installed {
        let folder = installer_folder();
        // The name is ours: the one in the answer could hold a path.
        let file = folder.join(SETUP);
        fs::create_dir_all(&folder).and_then(|()| fs::write(&file, &data)).map_err(|_| "readonly")?;
        Ok(Ready::Installer(file))
    } else {
        swap(&exe, &data).map_err(|_| "readonly")?;
        Ok(Ready::Portable)
    }
}

/// What the next version is told: which process to wait for, the version that
/// closed, and whether to stay in the notification area.
fn arguments(version: &str, hidden: bool) -> Vec<String> {
    let mut args = vec![UPDATED_ARG.to_string(), std::process::id().to_string(), version.to_string()];
    if hidden {
        args.push(TRAY_ARG.to_string());
    }
    args
}

/// The version that closed to open this one. The same as this one when the
/// update did not work.
pub fn updated_from(args: &[String]) -> Option<&str> {
    let at = args.iter().position(|arg| arg == UPDATED_ARG)?;
    args.get(at + 2).map(String::as_str)
}

/// The last thing the old version does. `version` is the one closing.
pub fn launch(ready: Ready, version: &str, hidden: bool) {
    let Ok(exe) = std::env::current_exe() else { return };
    let args = arguments(version, hidden);
    let handed_over = match &ready {
        // A copy of this program runs the installer and opens the app again
        // even when the installer fails: it must never leave the user without one.
        Ready::Installer(file) => {
            let helper = file.with_file_name(HELPER);
            fs::copy(&exe, &helper)
                .and_then(|_| Command::new(&helper).arg(INSTALL_ARG).arg(file).arg(&exe).args(&args).spawn())
                .is_ok()
        }
        Ready::Portable => false,
    };
    if !handed_over {
        let _ = Command::new(&exe).args(&args).spawn();
    }
}

/// The copy's job: waits for the app to close, installs, and opens the app.
/// Returns whether these arguments were for it.
pub fn install_from(args: &[String]) -> bool {
    let [first, file, exe, updated @ ..] = args else { return false };
    if first != INSTALL_ARG {
        return false;
    }
    if let Some(process) = updated.get(1).and_then(|id| id.parse().ok()) {
        wait_for(process);
    }
    // Silent, and keeps the shortcuts as they are.
    let _ = Command::new(file).args(["/S", "/UPDATE"]).status();
    let version = updated_from(updated).unwrap_or_default();
    let _ = Command::new(exe).args(arguments(version, updated.iter().any(|arg| arg == TRAY_ARG))).spawn();
    true
}

fn wait_for(process: u32) {
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, process);
        if !handle.is_null() {
            WaitForSingleObject(handle, WAIT_MS);
            CloseHandle(handle);
        }
    }
}

/// Runs before anything else: lets the old version finish closing, since only
/// one copy can be open, and clears what an update left behind.
pub fn finish(args: &[String]) {
    if let [first, process, ..] = args {
        if first == UPDATED_ARG {
            if let Ok(process) = process.parse() {
                wait_for(process);
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let _ = fs::remove_file(old_file(&exe));
    }
    for file in [SETUP, HELPER] {
        let _ = fs::remove_file(installer_folder().join(file));
    }
    let _ = fs::remove_dir(installer_folder());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(name: &str, data: &[u8]) -> Asset {
        Asset {
            name: name.into(),
            size: data.len(),
            digest: Some(format!("sha256:{}", sha256(data).unwrap())),
            browser_download_url: format!("{FILES}v9.9.9/{name}"),
        }
    }

    #[test]
    fn compares_versions_by_number() {
        assert!(newer("2.10.0", "2.9.9"));
        assert!(newer("3.0.0", "2.9.9"));
        assert!(!newer("2.7.0", "2.7.0"));
        assert!(!newer("2.6.9", "2.7.0"));
        assert!(!newer("2.8", "2.7.0"));
        assert!(!newer("2.8.0-beta", "2.7.0"));
    }

    #[test]
    fn tells_the_next_version_where_it_came_from() {
        let args = arguments("2.8.0", true);
        assert_eq!(updated_from(&args), Some("2.8.0"));
        assert!(args.iter().any(|arg| arg == TRAY_ARG));
        assert!(!arguments("2.8.0", false).iter().any(|arg| arg == TRAY_ARG));
        assert_eq!(updated_from(&[TRAY_ARG.to_string()]), None);
        assert!(!install_from(&args));
        assert!(!install_from(&[]));
    }

    #[test]
    fn reads_a_release_and_picks_the_right_file() {
        let release: Release = serde_json::from_str(
            r#"{"tag_name":"v2.5.0","draft":false,"assets":[
                {"name":"PingGrid-portatil.exe","size":3,"digest":"sha256:aa","browser_download_url":"u1","state":"uploaded"},
                {"name":"PingGrid_2.5.0_x64-setup.exe","size":4,"digest":null,"browser_download_url":"u2"}]}"#,
        )
        .unwrap();
        assert_eq!(release.version(), "2.5.0");
        assert_eq!(pick(&release, false).unwrap().browser_download_url, "u1");
        assert_eq!(pick(&release, true).unwrap().browser_download_url, "u2");
    }

    #[test]
    fn only_trusts_the_exact_file() {
        assert_eq!(sha256(b"abc").unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let good = asset("a.exe", b"abc");
        assert!(intact(b"abc", &good));
        assert!(!intact(b"abd", &good));
        assert!(!intact(b"ab", &good));
        assert!(!intact(b"abc", &Asset { digest: None, ..asset("a.exe", b"abc") }));
    }

    #[test]
    fn swaps_the_file_and_keeps_the_old_one_when_it_cannot() {
        let folder = std::env::temp_dir().join(format!("pinggrid-swap-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let exe = folder.join("My Pings.exe");
        fs::write(&exe, b"old").unwrap();
        swap(&exe, b"new").unwrap();
        assert_eq!(fs::read(&exe).unwrap(), b"new");
        assert_eq!(fs::read(old_file(&exe)).unwrap(), b"old");

        // The old copy cannot be moved away over a folder that is not empty.
        fs::remove_file(old_file(&exe)).unwrap();
        fs::create_dir_all(old_file(&exe).join("x")).unwrap();
        assert!(swap(&exe, b"newer").is_err());
        assert_eq!(fs::read(&exe).unwrap(), b"new");
        assert!(!beside(&exe, ".pinggrid-new").exists());
        fs::remove_dir_all(&folder).unwrap();
    }
}
