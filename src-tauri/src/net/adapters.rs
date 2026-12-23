//! The networks this computer is on: one per connected network card.

use std::net::Ipv4Addr;
use std::ptr::null;

use serde::Serialize;
use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetAdaptersAddresses, GAA_FLAG_INCLUDE_GATEWAYS, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
    GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH,
};
use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN, SOCKET_ADDRESS};

const IF_OPER_STATUS_UP: i32 = 1;
const IF_TYPE_ETHERNET: u32 = 6;
const IF_TYPE_LOOPBACK: u32 = 24;
const IF_TYPE_WIFI: u32 = 71;
const IF_TYPE_TUNNEL: u32 = 131;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Network {
    /// The name Windows shows, such as "Wi-Fi" or "Ethernet 2".
    pub name: String,
    /// The card's model, such as "Intel(R) Wi-Fi 6 AX201".
    pub description: String,
    /// "wifi", "ethernet", "vpn", "virtual" (virtual machines, WSL) or "other".
    pub kind: &'static str,
    /// Windows' number for the card, which routes refer to.
    pub index: u32,
    pub ip: Ipv4Addr,
    pub prefix: u8,
    pub gateway: Option<Ipv4Addr>,
    pub mac: Option<String>,
}

impl Network {
    pub fn contains(&self, ip: Ipv4Addr) -> bool {
        super::same_network(self.ip, ip, self.prefix)
    }

    /// The address that reaches every device of the network at once.
    pub fn broadcast(&self) -> Ipv4Addr {
        let host_bits = if self.prefix >= 32 { 0 } else { u32::MAX >> self.prefix };
        Ipv4Addr::from(u32::from(self.ip) | host_bits)
    }
}

unsafe fn ipv4(address: &SOCKET_ADDRESS) -> Option<Ipv4Addr> {
    let raw = address.lpSockaddr;
    if raw.is_null() || (*raw).sa_family != AF_INET {
        return None;
    }
    let inet = &*(raw as *const SOCKADDR_IN);
    Some(Ipv4Addr::from(inet.sin_addr.S_un.S_addr.to_ne_bytes()))
}

unsafe fn wide_text(text: *const u16) -> String {
    if text.is_null() {
        return String::new();
    }
    let length = (0..).take_while(|&i| *text.add(i) != 0).count();
    String::from_utf16_lossy(std::slice::from_raw_parts(text, length))
}

/// Connected cards with an IPv4 address, the one with internet first.
pub fn list() -> Vec<Network> {
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER | GAA_FLAG_INCLUDE_GATEWAYS;
    // u64 keeps the buffer aligned for the structures Windows writes in it.
    let mut buffer: Vec<u64> = vec![0; 2048];
    let mut size = (buffer.len() * 8) as u32;
    let mut result = ERROR_BUFFER_OVERFLOW;
    for _ in 0..3 {
        result = unsafe {
            GetAdaptersAddresses(u32::from(AF_INET), flags, null(), buffer.as_mut_ptr().cast(), &mut size)
        };
        if result != ERROR_BUFFER_OVERFLOW {
            break;
        }
        buffer = vec![0; (size as usize).div_ceil(8)];
    }
    if result != NO_ERROR {
        return Vec::new();
    }
    let mut networks = Vec::new();
    let mut adapter = buffer.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    unsafe {
        while !adapter.is_null() {
            let card = &*adapter;
            adapter = card.Next;
            if card.OperStatus != IF_OPER_STATUS_UP || matches!(card.IfType, IF_TYPE_LOOPBACK | IF_TYPE_TUNNEL) {
                continue;
            }
            let mut gateway = None;
            let mut next = card.FirstGatewayAddress;
            while !next.is_null() && gateway.is_none() {
                gateway = ipv4(&(*next).Address).filter(|ip| !ip.is_unspecified());
                next = (*next).Next;
            }
            let mac = (card.PhysicalAddressLength == 6)
                .then(|| super::mac_text(&card.PhysicalAddress[..6].try_into().unwrap()));
            let mut unicast = card.FirstUnicastAddress;
            while !unicast.is_null() {
                let address = &*unicast;
                unicast = address.Next;
                let Some(ip) = ipv4(&address.Address) else { continue };
                // 169.254.x.x: no network answered the card.
                if ip.is_link_local() || ip.is_loopback() {
                    continue;
                }
                let (name, description) = (wide_text(card.FriendlyName), wide_text(card.Description));
                networks.push(Network {
                    kind: kind_of(card.IfType, &name, &description),
                    name,
                    description,
                    index: card.Anonymous1.Anonymous.IfIndex,
                    ip,
                    prefix: address.OnLinkPrefixLength.min(32),
                    gateway,
                    mac: mac.clone(),
                });
            }
        }
    }
    // The network with a gateway is the one the user means; virtual cards
    // (Hyper-V, VirtualBox, VPNs) usually have none.
    let order = |kind: &str| match kind {
        "wifi" | "ethernet" => 0,
        "other" => 1,
        "vpn" => 2,
        _ => 3,
    };
    networks.sort_by_key(|n| (n.gateway.is_none(), order(n.kind)));
    networks
}

const VPN_WORDS: [&str; 12] = [
    "vpn", "tap", "sophos", "wireguard", "openvpn", "fortinet", "forticlient", "anyconnect", "globalprotect", "zerotier",
    "tailscale", "pangp",
];
const VIRTUAL_WORDS: [&str; 7] = ["virtual", "vethernet", "hyper-v", "vmware", "virtualbox", "wsl", "loopback"];

fn kind_of(if_type: u32, name: &str, description: &str) -> &'static str {
    let text = format!("{name} {description}").to_lowercase();
    let words = |list: &[&str]| list.iter().any(|w| text.split(|c: char| !c.is_alphanumeric() && c != '-').any(|part| part == *w || part.starts_with(w) && w.len() > 3));
    if words(&VPN_WORDS) {
        "vpn"
    } else if words(&VIRTUAL_WORDS) {
        "virtual"
    } else {
        match if_type {
            IF_TYPE_WIFI => "wifi",
            IF_TYPE_ETHERNET => "ethernet",
            _ => "other",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_this_computers_networks() {
        // Every test machine has at least one connected card.
        let networks = list();
        assert!(!networks.is_empty());
        assert!(networks.iter().all(|n| n.prefix <= 32 && !n.ip.is_loopback()));
    }

    #[test]
    fn finds_the_broadcast_address() {
        let network = Network {
            name: String::new(),
            description: String::new(),
            kind: "wifi",
            index: 1,
            ip: "192.168.0.10".parse().unwrap(),
            prefix: 24,
            gateway: None,
            mac: None,
        };
        assert_eq!(network.broadcast(), "192.168.0.255".parse::<Ipv4Addr>().unwrap());
        assert!(network.contains("192.168.0.77".parse().unwrap()));
        assert!(!network.contains("192.168.1.77".parse().unwrap()));
    }

    #[test]
    fn tells_vpns_and_virtual_cards_apart() {
        assert_eq!(kind_of(IF_TYPE_ETHERNET, "Ethernet 5", "Sophos TAP Adapter"), "vpn");
        assert_eq!(kind_of(IF_TYPE_ETHERNET, "Ethernet 3", "VirtualBox Host-Only Ethernet Adapter"), "virtual");
        assert_eq!(kind_of(IF_TYPE_ETHERNET, "vEthernet (WSL (Hyper-V firewall))", "Hyper-V Virtual Ethernet Adapter"), "virtual");
        assert_eq!(kind_of(IF_TYPE_ETHERNET, "Ethernet", "Realtek Gaming GbE Family Controller"), "ethernet");
        assert_eq!(kind_of(IF_TYPE_WIFI, "Wi-Fi", "Intel(R) Wi-Fi 6 AX201 160MHz"), "wifi");
    }
}
