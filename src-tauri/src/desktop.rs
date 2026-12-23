//! Windows integration: starting with Windows, and using less memory while
//! the window is hidden in the notification area.

use std::io;
use std::iter::once;

use tauri::WebviewWindow;
use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
#[cfg(test)]
use windows_sys::Win32::System::Registry::{RegGetValueW, RRF_RT_REG_SZ};
use windows_sys::Win32::System::Registry::{RegDeleteKeyValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};

/// Started by Windows: go straight to the notification area.
pub const TRAY_ARG: &str = "--tray";
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
/// The installer's uninstall hook removes this same value.
const RUN_VALUE: &str = "PingGrid";

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(once(0)).collect()
}

fn check(status: u32) -> io::Result<()> {
    if status == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(status as i32))
    }
}

fn set_run_value(name: &str, command: Option<&str>) -> io::Result<()> {
    let (key, name) = (wide(RUN_KEY), wide(name));
    let status = match command {
        Some(command) => {
            let data = wide(command);
            unsafe {
                RegSetKeyValueW(
                    HKEY_CURRENT_USER,
                    key.as_ptr(),
                    name.as_ptr(),
                    REG_SZ,
                    data.as_ptr().cast(),
                    (data.len() * 2) as u32,
                )
            }
        }
        None => match unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) } {
            ERROR_FILE_NOT_FOUND => 0,
            status => status,
        },
    };
    check(status)
}

#[cfg(test)]
fn run_value(name: &str) -> Option<String> {
    let (key, name) = (wide(RUN_KEY), wide(name));
    let mut buffer = vec![0u16; 1024];
    let mut size = (buffer.len() * 2) as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if status != 0 {
        return None;
    }
    let length = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    Some(String::from_utf16_lossy(&buffer[..length]))
}

/// Starts PingGrid with Windows, or stops doing so. Enabling it again also
/// fixes the path after the portable file was moved.
pub fn start_with_windows(enabled: bool) -> io::Result<()> {
    let command = match enabled {
        true => Some(format!("\"{}\" {TRAY_ARG}", std::env::current_exe()?.display())),
        false => None,
    };
    set_run_value(RUN_VALUE, command.as_deref())
}

/// Asks WebView2 to give memory back while nobody is looking at the page.
/// Scripts keep running, so alerts still arrive.
pub fn save_memory(window: &WebviewWindow, low: bool) {
    let _ = window.with_webview(move |webview| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core::Interface;
        let level = match low {
            true => COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            false => COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        // A hidden page stops drawing and slows its timers. Events from the
        // pings still arrive, so alerts keep working.
        let _ = webview.controller().SetIsVisible(!low);
        if let Ok(core) = webview.controller().CoreWebView2() {
            if let Ok(core) = core.cast::<ICoreWebView2_19>() {
                let _ = core.SetMemoryUsageTargetLevel(level);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_and_removes_the_run_value() {
        let name = "PingGrid-test-run-value";
        set_run_value(name, Some("\"C:\\x\\pinggrid.exe\" --tray")).unwrap();
        assert_eq!(run_value(name).as_deref(), Some("\"C:\\x\\pinggrid.exe\" --tray"));
        set_run_value(name, None).unwrap();
        assert_eq!(run_value(name), None);
        set_run_value(name, None).unwrap();
    }
}
