//! Finds the devices of a range of addresses and learns about each one:
//! 1. Who is there: ARP on this computer's own networks (finds devices that
//!    ignore pings), ping elsewhere, and a few TCP ports as a last resort.
//! 2. What it is: maker from the MAC, names from DNS, NetBIOS and mDNS,
//!    the usual service ports, the title of its web page, and UPnP.
//!
//! Each step sends the device again as it learns more, so the list fills in
//! while the scan runs.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex};
use std::thread;

use serde::Serialize;

use super::adapters::{self, Network};
use super::ports::{self, State};
use super::bonjour::{self, Announced};
use super::upnp::{self, Upnp};
use super::{arp, is_private_mac, mac_text, names, oui};
use crate::ping::{self, Kind};
use crate::web;

/// A scan larger than this is refused, so a typo cannot sweep a whole country.
pub const MAX_ADDRESSES: usize = 4096;
/// Addresses checked at once. ARP waits about a second on empty addresses.
const FINDERS: usize = 256;
/// Devices being named at once.
const NAMERS: usize = 24;
const SMALL_STACK: usize = 256 * 1024;

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Web {
    pub port: u16,
    pub secure: bool,
    pub status: u16,
    pub title: Option<String>,
    pub server: Option<String>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub ip: String,
    /// Ping time; None when the device ignores pings.
    pub ms: Option<u32>,
    pub ttl: Option<u8>,
    pub mac: Option<String>,
    pub vendor: Option<String>,
    /// A made-up MAC, as phones use per Wi-Fi network.
    pub private_mac: bool,
    pub dns: Option<String>,
    pub netbios: Option<String>,
    pub workgroup: Option<String>,
    pub mdns: Option<String>,
    pub upnp: Option<Upnp>,
    /// The name its owner gave it, as it announces itself ("iPhone de Carlos").
    pub friendly: Option<String>,
    /// The model it announces, such as "iPhone14,2".
    pub model: Option<String>,
    /// Services it announces with mDNS, such as "googlecast" or "airplay".
    pub announces: Vec<String>,
    /// Open ports among `ports::SERVICES`.
    pub services: Vec<u16>,
    /// Whether `services` was checked.
    pub checked: bool,
    pub web: Option<Web>,
    pub this_pc: bool,
    pub gateway: bool,
    /// Every step for this device has ended.
    pub done: bool,
}

pub struct Options {
    /// Look at the usual service ports and web pages too.
    pub services: bool,
    /// Ports being searched for: a device that answers only on one of them
    /// is found too.
    pub knock: Vec<u16>,
}

/// Longer lists of ports are not tried on addresses that look empty.
const KNOCK_MAX: usize = 32;

fn spawn_small<'scope>(scope: &'scope thread::Scope<'scope, '_>, job: impl FnOnce() + Send + 'scope) {
    let _ = thread::Builder::new().stack_size(SMALL_STACK).spawn_scoped(scope, job);
}

type Keep<'a> = &'a (dyn Fn() -> bool + Sync);

struct Scan<'a> {
    networks: Vec<Network>,
    wanted: HashSet<Ipv4Addr>,
    devices: Mutex<HashMap<Ipv4Addr, Device>>,
    /// What devices announced, kept for those not found yet.
    announced: Mutex<HashMap<Ipv4Addr, Announced>>,
    emit: &'a (dyn Fn(&Device) + Sync),
    keep_going: Keep<'a>,
    options: Options,
}

impl Scan<'_> {
    fn on_link(&self, ip: Ipv4Addr) -> bool {
        self.networks.iter().any(|n| n.contains(ip))
    }

    /// Changes a device and sends it again.
    fn update(&self, ip: Ipv4Addr, change: impl FnOnce(&mut Device)) {
        if !self.wanted.contains(&ip) {
            return;
        }
        let snapshot = {
            let mut devices = self.devices.lock().unwrap();
            let device = devices.entry(ip).or_insert_with(|| Device { ip: ip.to_string(), ..Device::default() });
            change(device);
            device.clone()
        };
        (self.emit)(&snapshot);
    }

    /// Changes a device only if it was found.
    fn update_found(&self, ip: Ipv4Addr, change: impl FnOnce(&mut Device)) {
        if self.devices.lock().unwrap().contains_key(&ip) {
            self.update(ip, change);
        }
    }

    fn set_announced(device: &mut Device, announced: &Announced) {
        device.friendly = announced.name.clone();
        device.model = announced.model.clone();
        device.announces = announced.services.clone();
    }

    fn set_mac(device: &mut Device, mac: [u8; 6]) {
        device.mac = Some(mac_text(&mac));
        device.private_mac = is_private_mac(&mac);
        device.vendor = oui::vendor(&mac).map(str::to_string);
    }

    /// Whether the address is in use. Sends the device when it is.
    fn find(&self, ip: Ipv4Addr) -> bool {
        if let Some(own) = self.networks.iter().find(|n| n.ip == ip) {
            let mac = own.mac.as_deref().and_then(super::parse_mac);
            self.update(ip, |d| {
                d.this_pc = true;
                d.ms = Some(0);
                d.netbios = std::env::var("COMPUTERNAME").ok();
                if let Some(mac) = mac {
                    Self::set_mac(d, mac);
                }
            });
            return true;
        }
        let on_link = self.on_link(ip);
        let mac = if on_link { arp::mac_of(ip) } else { None };
        // On this computer's network, no ARP answer means nobody is there.
        if on_link && mac.is_none() {
            return false;
        }
        let echo = ping::echo(IpAddr::V4(ip), if mac.is_some() { 700 } else { 1000 });
        let answered = echo.kind == Kind::Ok && echo.from == Some(IpAddr::V4(ip));
        let mut alive = mac.is_some() || answered;
        if !alive && (self.options.services || !self.options.knock.is_empty()) {
            // Windows computers elsewhere drop pings but answer on TCP.
            let mut list = vec![445, 80, 443, 22, 3389, 139];
            if self.options.knock.len() <= KNOCK_MAX {
                list.extend(self.options.knock.iter().filter(|p| !list.contains(p)).copied().collect::<Vec<u16>>());
            }
            let targets: Vec<SocketAddr> = list.iter().map(|&p| (ip, p).into()).collect();
            ports::scan(&targets, 900, 16, self.keep_going, &mut |_, state, _| {
                alive |= state != State::Filtered;
            });
        }
        if alive {
            let gateway = self.networks.iter().any(|n| n.gateway == Some(ip));
            self.update(ip, |d| {
                d.ms = answered.then_some(echo.ms);
                d.ttl = if answered { echo.ttl } else { None };
                d.gateway = gateway;
                if let Some(mac) = mac {
                    Self::set_mac(d, mac);
                }
            });
            // Found after the devices announced themselves.
            let announced = self.announced.lock().unwrap().get(&ip).cloned();
            if let Some(announced) = announced {
                self.update(ip, |d| Self::set_announced(d, &announced));
            }
        }
        alive
    }

    /// Names, services and web page, each looked up at the same time.
    fn learn(&self, ip: Ipv4Addr) {
        let on_link = self.on_link(ip);
        thread::scope(|scope| {
            spawn_small(scope, move || {
                if let Some(name) = ping::reverse(IpAddr::V4(ip)) {
                    self.update(ip, |d| d.dns = Some(name));
                }
            });
            spawn_small(scope, move || {
                if let Some(answer) = names::netbios(ip, 900) {
                    self.update(ip, |d| {
                        if !d.this_pc {
                            d.netbios = answer.name;
                        }
                        d.workgroup = answer.group;
                        if d.mac.is_none() {
                            if let Some(mac) = answer.mac {
                                Self::set_mac(d, mac);
                            }
                        }
                    });
                }
            });
            if on_link {
                spawn_small(scope, move || {
                    if let Some(name) = names::mdns(ip, 900) {
                        self.update(ip, |d| d.mdns = Some(name));
                    }
                });
            }
            if self.options.services {
                spawn_small(scope, move || self.check_services(ip));
            }
        });
        self.update(ip, |d| d.done = true);
    }

    fn check_services(&self, ip: Ipv4Addr) {
        let targets: Vec<SocketAddr> = ports::SERVICES.iter().map(|&p| (ip, p).into()).collect();
        let mut open = Vec::new();
        ports::scan(&targets, 1000, targets.len(), self.keep_going, &mut |i, state, _| {
            if state == State::Open {
                open.push(ports::SERVICES[i]);
            }
        });
        open.sort_unstable();
        let web_port = [80, 443, 8080, 8443, 8000, 5000, 5001].into_iter().find(|p| open.contains(p));
        self.update(ip, |d| {
            d.services = open;
            d.checked = true;
        });
        let Some(port) = web_port else { return };
        if !(self.keep_going)() {
            return;
        }
        let secure = matches!(port, 443 | 8443 | 5001);
        let url = format!("{}://{ip}:{port}/", if secure { "https" } else { "http" });
        if let Some(page) = web::page(&url, 2500, 64 * 1024) {
            let title = web::title(&page.body);
            self.update(ip, |d| {
                d.web = Some(Web { port, secure, status: page.status, title, server: page.server });
            });
        }
    }

    /// Asks the devices on this computer's network for the names their
    /// owners gave them.
    fn ask_names(&self) {
        let Some(network) = self.local_network() else { return };
        let answers = bonjour::browse(network.ip, 2500, self.keep_going);
        let answers: Vec<(Ipv4Addr, Announced)> = answers.into_iter().filter(|(ip, _)| self.wanted.contains(ip)).collect();
        self.announced.lock().unwrap().extend(answers.iter().cloned());
        for (ip, announced) in answers {
            self.update_found(ip, |d| Self::set_announced(d, &announced));
        }
    }

    fn local_network(&self) -> Option<&Network> {
        self.networks.iter().find(|n| self.wanted.iter().any(|ip| n.contains(*ip)))
    }

    /// Asks UPnP devices on this computer's network, then reads who they are.
    fn ask_upnp(&self) {
        let Some(network) = self.local_network() else { return };
        let answers = upnp::search(network.ip, 3000, self.keep_going);
        thread::scope(|scope| {
            for (ip, (location, server)) in answers {
                if !self.wanted.contains(&ip) {
                    continue;
                }
                scope.spawn(move || {
                    if let Some(found) = upnp::describe(ip, &location, server) {
                        self.update(ip, |d| d.upnp = Some(found));
                    }
                });
            }
        });
    }
}

/// Runs a whole scan. `progress` gets addresses checked, the total, and how
/// many devices are still being looked up.
pub fn run(
    addresses: &[Ipv4Addr],
    options: Options,
    keep_going: Keep,
    emit: &(dyn Fn(&Device) + Sync),
    progress: &(dyn Fn(usize, usize, usize) + Sync),
) {
    let scan = Scan {
        networks: adapters::list(),
        wanted: addresses.iter().copied().collect(),
        devices: Mutex::default(),
        announced: Mutex::default(),
        emit,
        keep_going,
        options,
    };
    let total = addresses.len();
    let next = AtomicUsize::new(0);
    let checked = AtomicUsize::new(0);
    let learning = AtomicUsize::new(0);
    let (found, queue) = mpsc::channel::<Ipv4Addr>();
    let queue = Mutex::new(queue);
    let report = || progress(checked.load(Ordering::SeqCst), total, learning.load(Ordering::SeqCst));
    thread::scope(|scope| {
        let small = || thread::Builder::new().stack_size(SMALL_STACK);
        let scan = &scan;
        let (next, checked, learning, queue, report) = (&next, &checked, &learning, &queue, &report);
        small().spawn_scoped(scope, move || scan.ask_upnp()).ok();
        small().spawn_scoped(scope, move || scan.ask_names()).ok();
        for _ in 0..FINDERS.min(total) {
            let found = found.clone();
            small()
                .spawn_scoped(scope, move || loop {
                    let index = next.fetch_add(1, Ordering::SeqCst);
                    if index >= total || !keep_going() {
                        break;
                    }
                    let ip = addresses[index];
                    if scan.find(ip) {
                        learning.fetch_add(1, Ordering::SeqCst);
                        let _ = found.send(ip);
                    }
                    checked.fetch_add(1, Ordering::SeqCst);
                    report();
                })
                .ok();
        }
        drop(found);
        for _ in 0..NAMERS {
            small()
                .spawn_scoped(scope, move || loop {
                    let Ok(ip) = queue.lock().unwrap().recv() else { break };
                    if keep_going() {
                        scan.learn(ip);
                    }
                    learning.fetch_sub(1, Ordering::SeqCst);
                    report();
                })
                .ok();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_this_computer_on_its_own_network() {
        let Some(network) = adapters::list().into_iter().next() else { return };
        let seen = Mutex::new(Vec::new());
        run(
            &[network.ip, Ipv4Addr::new(192, 0, 2, 1)],
            Options { services: false, knock: vec![] },
            &|| true,
            &|device| seen.lock().unwrap().push(device.clone()),
            &|_, _, _| {},
        );
        let seen = seen.into_inner().unwrap();
        let last = seen.iter().rev().find(|d| d.ip == network.ip.to_string()).unwrap();
        assert!(last.this_pc && last.done);
        assert!(seen.iter().all(|d| d.ip != "192.0.2.1"));
    }

    /// Scans the first network of this computer and prints what it finds:
    /// cargo test scans_this_network -- --ignored --nocapture
    #[test]
    #[ignore]
    fn scans_this_network() {
        let network = adapters::list().into_iter().next().unwrap();
        let base = u32::from(network.ip) & 0xFFFF_FF00;
        let addresses: Vec<Ipv4Addr> = (1..=254).map(|n| Ipv4Addr::from(base | n)).collect();
        let devices = Mutex::new(HashMap::new());
        let began = std::time::Instant::now();
        let first_pass = Mutex::new(None);
        run(
            &addresses,
            Options { services: true, knock: vec![] },
            &|| true,
            &|device| {
                devices.lock().unwrap().insert(device.ip.clone(), device.clone());
            },
            &|done, total, _| {
                if done == total {
                    first_pass.lock().unwrap().get_or_insert(began.elapsed());
                }
            },
        );
        println!("found {} devices; every address checked after {:?}; all done after {:?}",
            devices.lock().unwrap().len(), first_pass.lock().unwrap(), began.elapsed());
        let mut list: Vec<Device> = devices.into_inner().unwrap().into_values().collect();
        list.sort_by_key(|d| d.ip.parse::<Ipv4Addr>().unwrap());
        for d in list {
            println!("{:?}", d);
        }
    }
}
