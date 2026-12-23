//! Asks the local network who has an address. Every device must answer ARP
//! to talk at all, so this finds computers whose firewall drops pings.

use std::net::Ipv4Addr;

use windows_sys::Win32::NetworkManagement::IpHelper::SendARP;

/// The device's MAC, or None if nobody on this network has the address.
/// Takes up to about a second when nobody answers.
pub fn mac_of(ip: Ipv4Addr) -> Option<[u8; 6]> {
    let mut mac = [0u8; 8];
    let mut length = mac.len() as u32;
    let result = unsafe { SendARP(u32::from_ne_bytes(ip.octets()), 0, mac.as_mut_ptr().cast(), &mut length) };
    if result != 0 || length != 6 || mac[..6] == [0; 6] {
        return None;
    }
    Some(mac[..6].try_into().unwrap())
}
