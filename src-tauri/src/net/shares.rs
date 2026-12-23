//! Folders and printers a computer shares on the network (SMB), as Windows
//! Explorer shows them under \\address. Uses the user's own Windows login.

use std::ptr::{null_mut};

use serde::Serialize;
use windows_sys::Win32::NetworkManagement::NetManagement::NetApiBufferFree;
use windows_sys::Win32::Storage::FileSystem::{NetShareEnum, SHARE_INFO_1, STYPE_SPECIAL};

const MAX_PREFERRED_LENGTH: u32 = u32::MAX;
const ERROR_MORE_DATA: u32 = 234;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Share {
    pub name: String,
    pub remark: String,
    /// "disk", "printer" or "other".
    pub kind: &'static str,
}

unsafe fn wide_text(text: *const u16) -> String {
    if text.is_null() {
        return String::new();
    }
    let length = (0..).take_while(|&i| *text.add(i) != 0).count();
    String::from_utf16_lossy(std::slice::from_raw_parts(text, length))
}

/// The visible shares. Hidden ones (C$, ADMIN$, IPC$) are left out.
/// Err holds the Windows error: 5 means a password is needed.
pub fn list(host: &str) -> Result<Vec<Share>, u32> {
    let server: Vec<u16> = format!("\\\\{host}").encode_utf16().chain([0]).collect();
    let mut buffer: *mut u8 = null_mut();
    let (mut read, mut total) = (0u32, 0u32);
    let result = unsafe {
        NetShareEnum(server.as_ptr(), 1, &mut buffer, MAX_PREFERRED_LENGTH, &mut read, &mut total, null_mut())
    };
    if result != 0 && result != ERROR_MORE_DATA {
        return Err(result);
    }
    let mut shares = Vec::new();
    unsafe {
        let items = std::slice::from_raw_parts(buffer as *const SHARE_INFO_1, read as usize);
        for item in items {
            if item.shi1_type & STYPE_SPECIAL != 0 {
                continue;
            }
            shares.push(Share {
                name: wide_text(item.shi1_netname),
                remark: wide_text(item.shi1_remark),
                kind: match item.shi1_type & 0xFF {
                    0 => "disk",
                    1 => "printer",
                    _ => "other",
                },
            });
        }
        if !buffer.is_null() {
            NetApiBufferFree(buffer.cast());
        }
    }
    shares.sort_by_key(|s| s.name.to_lowercase());
    Ok(shares)
}
