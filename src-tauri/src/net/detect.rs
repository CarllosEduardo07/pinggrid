//! Finds networks this computer can reach besides its own, so they can be
//! scanned without typing them:
//! - on the way to the internet: a modem in front of the router has its own
//!   network (192.168.8.0/24 behind 192.168.0.1, say);
//! - routes set on this computer (VPNs, other offices);
//! - routers that answer at the addresses routers usually take.
//!
//! A router only counts when it is a few steps away and shows an admin page,
//! so the internet provider's own equipment is left out.

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::ptr::null_mut;
use std::sync::Mutex;
use std::thread;

use serde::Serialize;
use windows_sys::Win32::NetworkManagement::IpHelper::{FreeMibTable, GetIpForwardTable2, MIB_IPFORWARD_TABLE2};
use windows_sys::Win32::Networking::WinSock::AF_INET;

use super::adapters::Network;
use super::ports::{self, State};
use crate::ping::{self, Kind};

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// "192.168.8.0/24".
    pub range: String,
    /// The router seen there.
    pub gateway: Option<String>,
    /// "path" (on the way to the internet), "route" or "router".
    pub how: &'static str,
    /// For a route: the card it goes through, such as "Ethernet 5".
    pub via: Option<String>,
    /// That card is a VPN.
    pub vpn: bool,
}

/// Addresses home and office routers usually take.
const USUAL_ROUTERS: [[u8; 4]; 34] = [
    [192, 168, 0, 1],
    [192, 168, 1, 1],
    [192, 168, 2, 1],
    [192, 168, 3, 1],
    [192, 168, 4, 1],
    [192, 168, 5, 1],
    [192, 168, 8, 1],
    [192, 168, 10, 1],
    [192, 168, 11, 1],
    [192, 168, 15, 1],
    [192, 168, 20, 1],
    [192, 168, 25, 1],
    [192, 168, 31, 1],
    [192, 168, 43, 1],
    [192, 168, 50, 1],
    [192, 168, 68, 1],
    [192, 168, 88, 1],
    [192, 168, 100, 1],
    [192, 168, 123, 254],
    [192, 168, 0, 254],
    [192, 168, 1, 254],
    [192, 168, 15, 254],
    [192, 168, 18, 1],
    [192, 168, 254, 254],
    [10, 0, 0, 1],
    [10, 0, 0, 138],
    [10, 0, 1, 1],
    [10, 1, 1, 1],
    [10, 10, 10, 1],
    [10, 0, 10, 1],
    [172, 16, 0, 1],
    [172, 16, 1, 1],
    [172, 20, 10, 1],
    [192, 168, 254, 1],
];

/// Routers further than this many steps belong to someone else.
const MAX_STEPS: u8 = 4;

/// The /24 an address is in: "192.168.8.0/24".
pub fn range_of(ip: Ipv4Addr) -> String {
    let [a, b, c, _] = ip.octets();
    format!("{a}.{b}.{c}.0/24")
}

/// Whether a router shows a page to manage it.
fn has_admin_page(ip: Ipv4Addr) -> bool {
    let targets: Vec<SocketAddr> = [80, 443, 8080].iter().map(|&p| (ip, p).into()).collect();
    let mut open = false;
    ports::scan(&targets, 900, targets.len(), &|| true, &mut |_, state, _| open |= state == State::Open);
    open
}

/// Private routers on the way to the internet, nearest first.
fn on_the_way() -> Vec<Ipv4Addr> {
    let far = IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8));
    let hops: Vec<Option<(Kind, IpAddr)>> = thread::scope(|scope| {
        let jobs: Vec<_> = (1..=MAX_STEPS)
            .map(|ttl| scope.spawn(move || {
                let reply = ping::probe(far, None, ttl, 900);
                reply.from.map(|from| (reply.kind, from))
            }))
            .collect();
        jobs.into_iter().map(|job| job.join().ok().flatten()).collect()
    });
    let mut found = Vec::new();
    for hop in hops {
        match hop {
            Some((Kind::Ttl, IpAddr::V4(ip))) if ip.is_private() => found.push(ip),
            // A public address: the provider starts here.
            Some((_, IpAddr::V4(ip))) if !ip.is_private() => break,
            Some((Kind::Ok, _)) => break,
            _ => {}
        }
    }
    found
}

/// Private networks in this computer's route table, with the card each
/// goes through.
fn routes() -> Vec<(Ipv4Addr, u8, u32)> {
    let mut found = Vec::new();
    unsafe {
        let mut table: *mut MIB_IPFORWARD_TABLE2 = null_mut();
        if GetIpForwardTable2(AF_INET, &mut table) != 0 || table.is_null() {
            return found;
        }
        let rows = std::slice::from_raw_parts((*table).Table.as_ptr(), (*table).NumEntries as usize);
        for row in rows {
            let prefix = row.DestinationPrefix.PrefixLength;
            let address = Ipv4Addr::from(row.DestinationPrefix.Prefix.Ipv4.sin_addr.S_un.S_addr.to_ne_bytes());
            if (16..=30).contains(&prefix) && address.is_private() {
                found.push((address, prefix, row.InterfaceIndex));
            }
        }
        FreeMibTable(table as *const _);
    }
    found
}

/// The range to scan for a route: all of it when it fits a scan, otherwise
/// its first /24.
fn piece(address: Ipv4Addr, prefix: u8) -> String {
    if prefix < 20 {
        return range_of(address);
    }
    let mask = u32::MAX << (32 - prefix);
    format!("{}/{prefix}", Ipv4Addr::from(u32::from(address) & mask))
}

/// Networks reachable from here that are not this computer's own.
pub fn find(own: &[Network]) -> Vec<Found> {
    let mine = |ip: Ipv4Addr| own.iter().any(|n| n.contains(ip));
    let found = Mutex::new(BTreeMap::<String, Found>::new());
    let add = |range: String, gateway: Option<Ipv4Addr>, how: &'static str, card: Option<&Network>| {
        let mut found = found.lock().unwrap();
        found.entry(range.clone()).or_insert(Found {
            range,
            gateway: gateway.map(|g| g.to_string()),
            how,
            via: card.map(|c| c.name.clone()),
            vpn: card.is_some_and(|c| c.kind == "vpn"),
        });
    };
    thread::scope(|scope| {
        scope.spawn(|| {
            for ip in on_the_way() {
                if !mine(ip) && has_admin_page(ip) {
                    add(range_of(ip), Some(ip), "path", None);
                }
            }
        });
        scope.spawn(|| {
            for (address, prefix, index) in routes() {
                if !mine(address) {
                    add(piece(address, prefix), None, "route", own.iter().find(|n| n.index == index));
                }
            }
        });
        for ip in USUAL_ROUTERS.map(Ipv4Addr::from) {
            if mine(ip) {
                continue;
            }
            let add = &add;
            let _ = thread::Builder::new().stack_size(256 * 1024).spawn_scoped(scope, move || {
                let reply = ping::probe(IpAddr::V4(ip), None, MAX_STEPS, 700);
                if reply.kind == Kind::Ok && reply.from == Some(IpAddr::V4(ip)) && has_admin_page(ip) {
                    add(range_of(ip), Some(ip), "router", None);
                }
            });
        }
    });
    // Own networks may also show up as routes.
    found
        .into_inner()
        .unwrap()
        .into_values()
        .filter(|f| f.range.split('/').next().and_then(|a| a.parse().ok()).is_none_or(|a| !mine(a)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_ranges() {
        assert_eq!(range_of(Ipv4Addr::new(192, 168, 8, 1)), "192.168.8.0/24");
        assert_eq!(piece(Ipv4Addr::new(10, 8, 0, 0), 16), "10.8.0.0/24");
        assert_eq!(piece(Ipv4Addr::new(192, 168, 8, 0), 23), "192.168.8.0/23");
        assert_eq!(piece(Ipv4Addr::new(172, 16, 17, 5), 22), "172.16.16.0/22");
        assert_eq!(piece(Ipv4Addr::new(10, 8, 3, 64), 26), "10.8.3.64/26");
    }

    /// cargo test finds_other_networks -- --ignored --nocapture
    #[test]
    #[ignore]
    fn finds_other_networks() {
        let began = std::time::Instant::now();
        let found = find(&super::super::adapters::list());
        println!("{found:?} in {:?}", began.elapsed());
    }
}
