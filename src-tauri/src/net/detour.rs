//! Pings between two ranges of the same card. Windows sends them straight to
//! the target, but the target answers through its router, which drops an
//! answer to a question it never saw. A route to that one address through the
//! router of the chosen range makes both ways the same.
//!
//! Changing routes needs an administrator, so the app starts itself again
//! with `--detour` and Windows asks the user. That copy opens no window: it
//! changes the route, tests it, undoes it if it does not help, and leaves.

use std::net::{IpAddr, Ipv4Addr};
use std::os::windows::process::CommandExt;
use std::process::Command;
use std::ptr::null_mut;
use std::thread;
use std::time::Duration;

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_CANCELLED, WAIT_OBJECT_0};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    CreateIpForwardEntry2, DeleteIpForwardEntry2, FreeMibTable, GetIpForwardTable2, InitializeIpForwardEntry,
    MIB_IPFORWARD_ROW2, MIB_IPFORWARD_TABLE2,
};
use windows_sys::Win32::Networking::WinSock::AF_INET;
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

use super::adapters::{self, Network};
use super::arp;
use crate::ping::{self, Kind, Reply};

const FLAG: &str = "--detour";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// The user reads the question from Windows first, then routers are tested.
const WAIT_MS: u32 = 180_000;
const TRIES: usize = 4;
/// Blocks of 256 addresses searched for the router, in a very large range.
const MAX_BLOCKS: usize = 16;
const TIMEOUT_MS: u32 = 1000;

// What the copy with administrator rights answers, as its exit code.
const DONE: i32 = 0;
const FAILED: i32 = 1;
const NO_HELP: i32 = 2;

/// The networks of a ping that crosses ranges: where it leaves from and the
/// range, on the same card, that the target is in.
fn crossing(networks: &[Network], source: Ipv4Addr, target: Ipv4Addr) -> Option<(&Network, &Network)> {
    let from = networks.iter().find(|n| n.ip == source)?;
    if from.contains(target) || networks.iter().any(|n| n.ip == target) {
        return None;
    }
    let to = networks.iter().find(|n| n.index == from.index && n.contains(target))?;
    Some((from, to))
}

/// Where the router of the chosen range may be. Windows often does not know
/// it: only one of the ranges has a gateway set. Routers usually keep the
/// same last number in every range, or are the first or last address.
///
/// A range may hold several blocks of 256 addresses, and the router is in just
/// one of them: from 172.20.8.11/23 it can be 172.20.9.254.
fn router_guesses(from: &Network) -> Vec<Ipv4Addr> {
    let last = from.gateway.map(|g| g.octets()[3]);
    let in_block = |block: u32| last.into_iter().chain([254, 1]).map(move |d| Ipv4Addr::from(block | u32::from(d)));
    let (own, end) = (u32::from(from.ip) & !0xFF, u32::from(from.broadcast()));
    let start = u32::from(from.ip) & u32::MAX.checked_shl(32 - u32::from(from.prefix)).unwrap_or(0);
    let mut guesses: Vec<Ipv4Addr> = from.gateway.into_iter().filter(|g| from.contains(*g)).collect();
    guesses.extend(in_block(own));
    guesses.extend([start.saturating_add(1), end.saturating_sub(1)].map(Ipv4Addr::from));
    guesses.extend((start & !0xFF..=end).step_by(256).take(MAX_BLOCKS).flat_map(in_block));
    let mut seen = Vec::new();
    guesses.retain(|ip| {
        let new = *ip != from.ip && from.contains(*ip) && *ip != from.broadcast() && !seen.contains(ip);
        seen.push(*ip);
        new
    });
    guesses
}

/// The guesses that exist on the network. All are asked at once, since an
/// address nobody has takes seconds. The same device as the known gateway
/// comes first: it is the router, answering in this range too.
fn routers(from: &Network) -> Vec<Ipv4Addr> {
    let guesses = router_guesses(from);
    let (gateway, macs) = thread::scope(|scope| {
        let gateway = from.gateway.map(|ip| scope.spawn(move || arp::mac_of(ip)));
        let asked: Vec<_> = guesses.iter().map(|ip| scope.spawn(move || arp::mac_of(*ip))).collect();
        let macs: Vec<_> = asked.into_iter().map(|thread| thread.join().ok().flatten()).collect();
        (gateway.and_then(|thread| thread.join().ok().flatten()), macs)
    });
    let mut found: Vec<_> = guesses.into_iter().zip(macs).filter(|(_, mac)| mac.is_some()).collect();
    found.sort_by_key(|(_, mac)| *mac != gateway);
    found.into_iter().map(|(ip, _)| ip).collect()
}

fn number(ip: Ipv4Addr) -> u32 {
    u32::from_ne_bytes(ip.octets())
}

/// The routes made for this one address, through a router.
fn routes_to(target: Ipv4Addr) -> Vec<MIB_IPFORWARD_ROW2> {
    unsafe {
        let mut table: *mut MIB_IPFORWARD_TABLE2 = null_mut();
        if GetIpForwardTable2(AF_INET, &mut table) != 0 || table.is_null() {
            return Vec::new();
        }
        let rows = std::slice::from_raw_parts((*table).Table.as_ptr(), (*table).NumEntries as usize);
        let found = rows
            .iter()
            .filter(|row| {
                row.DestinationPrefix.PrefixLength == 32
                    && row.DestinationPrefix.Prefix.Ipv4.sin_addr.S_un.S_addr == number(target)
                    && row.NextHop.Ipv4.sin_addr.S_un.S_addr != 0
            })
            .copied()
            .collect();
        FreeMibTable(table as *const _);
        found
    }
}

/// The router a target was sent through, if there is a route just for it.
pub fn router_of(target: Ipv4Addr) -> Option<Ipv4Addr> {
    routes_to(target).first().map(|row| Ipv4Addr::from(unsafe { row.NextHop.Ipv4.sin_addr.S_un.S_addr }.to_ne_bytes()))
}

/// A route that lasts until it is removed or Windows restarts.
fn trial(target: Ipv4Addr, router: Ipv4Addr, card: u32) -> MIB_IPFORWARD_ROW2 {
    unsafe {
        let mut row: MIB_IPFORWARD_ROW2 = std::mem::zeroed();
        InitializeIpForwardEntry(&mut row);
        row.InterfaceIndex = card;
        row.DestinationPrefix.PrefixLength = 32;
        row.DestinationPrefix.Prefix.Ipv4.sin_family = AF_INET;
        row.DestinationPrefix.Prefix.Ipv4.sin_addr.S_un.S_addr = number(target);
        row.NextHop.Ipv4.sin_family = AF_INET;
        row.NextHop.Ipv4.sin_addr.S_un.S_addr = number(router);
        row.Metric = 1;
        // MIB_IPPROTO_NETMGMT: set by an administrator.
        row.Protocol = 3;
        row
    }
}

/// Windows' own route.exe. Never looked for in the PATH, as this runs with
/// administrator rights.
fn route_exe(arguments: &[&str]) -> bool {
    let mut folder = [0u16; 260];
    let length = unsafe { GetSystemDirectoryW(folder.as_mut_ptr(), folder.len() as u32) } as usize;
    if length == 0 || length >= folder.len() {
        return false;
    }
    let exe = format!("{}\\route.exe", String::from_utf16_lossy(&folder[..length]));
    Command::new(exe).args(arguments).creation_flags(CREATE_NO_WINDOW).status().is_ok_and(|s| s.success())
}

/// Whether the target answers. The first tries may be lost while Windows and
/// the router learn the new way.
fn answers(target: Ipv4Addr, port: Option<u16>, source: Option<Ipv4Addr>) -> bool {
    let (ip, source) = (IpAddr::V4(target), source.map(IpAddr::V4));
    let good = |reply: Reply| matches!(reply.kind, Kind::Ok | Kind::Refused);
    (0..TRIES).any(|_| {
        good(match port {
            Some(port) => ping::connect_from(ip, port, source, TIMEOUT_MS),
            None => ping::echo_from(ip, source, TIMEOUT_MS),
        })
    })
}

/// Finds the router that makes the ping work and keeps the route. Leaves
/// everything as it was when none does.
fn add(target: Ipv4Addr, port: Option<u16>, source: Ipv4Addr) -> i32 {
    let networks = adapters::list();
    let Some((from, _)) = crossing(&networks, source, target) else { return FAILED };
    if router_of(target).is_some() {
        return NO_HELP;
    }
    for router in routers(from) {
        let row = trial(target, router, from.index);
        if unsafe { CreateIpForwardEntry2(&row) } != 0 {
            return FAILED;
        }
        thread::sleep(Duration::from_millis(300));
        // Other programs let Windows pick the address, and must still get there.
        let works = answers(target, port, Some(source)) && answers(target, port, None);
        unsafe { DeleteIpForwardEntry2(&row) };
        if !works {
            continue;
        }
        // Only route.exe also writes the route down for the next start, and
        // only when Windows is left to find the card by the router.
        route_exe(&["-p", "add", &target.to_string(), "mask", "255.255.255.255", &router.to_string(), "metric", "1"]);
        return if router_of(target) == Some(router) { DONE } else { FAILED };
    }
    NO_HELP
}

fn remove(target: Ipv4Addr) -> i32 {
    while let Some(router) = router_of(target) {
        route_exe(&["delete", &target.to_string(), "mask", "255.255.255.255", &router.to_string()]);
        if router_of(target) == Some(router) {
            return FAILED;
        }
    }
    DONE
}

/// Does what `--detour` asks and returns the exit code. None when the app was
/// started the usual way.
pub fn run_from(arguments: &[String]) -> Option<i32> {
    let (flag, rest) = arguments.split_first()?;
    if flag != FLAG {
        return None;
    }
    let rest: Vec<&str> = rest.iter().map(String::as_str).collect();
    Some(match rest[..] {
        ["add", target, port, source] => match (target.parse(), port.parse::<u16>(), source.parse()) {
            (Ok(target), Ok(port), Ok(source)) => add(target, Some(port).filter(|p| *p > 0), source),
            _ => FAILED,
        },
        ["remove", target] => target.parse().map_or(FAILED, remove),
        _ => FAILED,
    })
}

/// Runs this program again as administrator and waits for its answer:
/// "done", "nohelp", "denied" when the user said no, or "failed".
fn elevated(parameters: &str) -> &'static str {
    let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let Ok(exe) = std::env::current_exe() else { return "failed" };
    let (verb, file, parameters) = (wide("runas"), wide(&exe.to_string_lossy()), wide(&format!("{FLAG} {parameters}")));
    unsafe {
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = parameters.as_ptr();
        info.nShow = SW_HIDE;
        if ShellExecuteExW(&mut info) == 0 {
            return if GetLastError() == ERROR_CANCELLED { "denied" } else { "failed" };
        }
        if info.hProcess.is_null() {
            return "failed";
        }
        let mut code = FAILED as u32;
        if WaitForSingleObject(info.hProcess, WAIT_MS) == WAIT_OBJECT_0 {
            GetExitCodeProcess(info.hProcess, &mut code);
        }
        CloseHandle(info.hProcess);
        match code as i32 {
            DONE => "done",
            NO_HELP => "nohelp",
            _ => "failed",
        }
    }
}

/// Asks for administrator rights and sends the target through the router of
/// the range `source` is in.
pub fn ask_add(target: Ipv4Addr, port: Option<u16>, source: Ipv4Addr) -> &'static str {
    elevated(&format!("add {target} {} {source}", port.unwrap_or(0)))
}

/// Asks for administrator rights and takes the route away.
pub fn ask_remove(target: Ipv4Addr) -> &'static str {
    elevated(&format!("remove {target}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn network(ip: &str, prefix: u8, index: u32, gateway: Option<&str>) -> Network {
        Network {
            name: String::new(),
            description: String::new(),
            kind: "ethernet",
            index,
            ip: ip.parse().unwrap(),
            prefix,
            gateway: gateway.map(|g| g.parse().unwrap()),
            mac: None,
        }
    }

    fn ip(text: &str) -> Ipv4Addr {
        text.parse().unwrap()
    }

    #[test]
    fn only_crosses_ranges_of_the_same_card() {
        let networks = [
            network("172.20.10.50", 24, 18, Some("172.20.10.254")),
            network("172.20.9.60", 23, 18, Some("172.20.10.254")),
            network("192.168.56.1", 24, 9, None),
        ];
        let crosses = |source: &str, target: &str| crossing(&networks, ip(source), ip(target)).map(|(_, to)| to.ip);
        assert_eq!(crosses("172.20.9.60", "172.20.10.70"), Some(ip("172.20.10.50")));
        assert_eq!(crosses("172.20.9.60", "172.20.8.17"), None);
        assert_eq!(crosses("172.20.9.60", "8.8.8.8"), None);
        assert_eq!(crosses("192.168.56.1", "172.20.10.70"), None);
        // This computer itself.
        assert_eq!(crosses("172.20.9.60", "172.20.10.50"), None);
    }

    #[test]
    fn guesses_the_router_of_a_range() {
        let guesses = |n: Network| router_guesses(&n).iter().map(Ipv4Addr::to_string).collect::<Vec<_>>();
        // The gateway belongs to the other range: the same last number comes first.
        assert_eq!(
            guesses(network("172.20.9.60", 23, 1, Some("172.20.10.253"))),
            ["172.20.9.253", "172.20.9.254", "172.20.9.1", "172.20.8.1", "172.20.8.253", "172.20.8.254"]
        );
        assert_eq!(guesses(network("172.20.9.60", 24, 1, Some("172.20.9.7"))), ["172.20.9.7", "172.20.9.254", "172.20.9.1"]);
        assert_eq!(guesses(network("172.20.9.1", 24, 1, None)), ["172.20.9.254"]);
        // The router is in the other half of the range.
        assert!(guesses(network("172.20.8.11", 23, 1, Some("172.20.10.254"))).contains(&"172.20.9.254".to_string()));
        // Never outside the range: only its first and last addresses fit.
        assert_eq!(guesses(network("10.0.0.130", 28, 1, None)), ["10.0.0.129", "10.0.0.142"]);
        // A very large range is not searched whole, but its ends are.
        let large = guesses(network("10.1.77.5", 8, 1, None));
        assert!(large.len() <= 2 * MAX_BLOCKS + 4);
        assert!(["10.1.77.254", "10.0.0.1", "10.255.255.254"].iter().all(|ip| large.contains(&ip.to_string())));
    }

    #[test]
    fn refuses_what_it_does_not_know() {
        let run = |text: &str| run_from(&text.split_whitespace().map(String::from).collect::<Vec<_>>());
        assert_eq!(run(""), None);
        assert_eq!(run("--other"), None);
        assert_eq!(run("--detour"), Some(FAILED));
        assert_eq!(run("--detour add 1.2.3.4 0"), Some(FAILED));
        assert_eq!(run("--detour add site.com 0 1.2.3.4"), Some(FAILED));
        // Not an address of this computer: refused before touching anything.
        assert_eq!(run("--detour add 192.0.2.1 0 192.0.2.2"), Some(FAILED));
        assert_eq!(router_of(ip("192.0.2.1")), None);
    }
}
