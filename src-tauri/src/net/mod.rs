//! The network view: finds the devices of a network, names them, and checks
//! their ports. Everything runs without administrator rights or extra drivers,
//! except `detour`, which asks for them.

pub mod adapters;
pub mod arp;
pub mod bonjour;
pub mod detect;
pub mod detour;
pub mod discover;
pub mod names;
pub mod nmap;
pub mod oui;
pub mod ports;
pub mod shares;
pub mod upnp;
pub mod wake;

use std::net::Ipv4Addr;

/// "AA:BB:CC:DD:EE:FF".
pub fn mac_text(mac: &[u8; 6]) -> String {
    mac.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":")
}

/// Phones and newer computers make up a MAC for each Wi-Fi network. Those
/// have the "locally administered" bit set and no maker behind them.
pub fn is_private_mac(mac: &[u8; 6]) -> bool {
    mac[0] & 0x02 != 0
}

/// Reads "AA:BB:CC:DD:EE:FF", "AA-BB-..." or "AABBCCDDEEFF".
pub fn parse_mac(text: &str) -> Option<[u8; 6]> {
    let digits: String = text.chars().filter(|c| !matches!(c, ':' | '-' | '.' | ' ')).collect();
    if digits.len() != 12 || !digits.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let mut mac = [0u8; 6];
    for (i, byte) in mac.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&digits[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(mac)
}

/// Whether two addresses share a network of `prefix` bits.
pub fn same_network(a: Ipv4Addr, b: Ipv4Addr, prefix: u8) -> bool {
    let mask = if prefix == 0 { 0 } else { u32::MAX << (32 - u32::from(prefix.min(32))) };
    u32::from(a) & mask == u32::from(b) & mask
}

/// Keeps printable characters on one line, at most `max` of them.
pub fn clean_text(text: &str, max: usize) -> String {
    let one_line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if one_line.chars().count() <= max {
        one_line
    } else {
        one_line.chars().take(max.saturating_sub(1)).collect::<String>() + "…"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_and_writes_mac_addresses() {
        let mac = [0x3c, 0x52, 0x82, 0x0a, 0xff, 0x01];
        assert_eq!(mac_text(&mac), "3C:52:82:0A:FF:01");
        assert_eq!(parse_mac("3c-52-82-0a-ff-01"), Some(mac));
        assert_eq!(parse_mac("3C5282 0AFF01"), Some(mac));
        assert_eq!(parse_mac("3C:52:82:0A:FF"), None);
        assert_eq!(parse_mac("GG:52:82:0A:FF:01"), None);
        assert!(is_private_mac(&[0xda, 0, 0, 0, 0, 1]));
        assert!(!is_private_mac(&mac));
    }

    #[test]
    fn tells_who_shares_a_network() {
        let ip = |text: &str| text.parse::<Ipv4Addr>().unwrap();
        assert!(same_network(ip("192.168.0.10"), ip("192.168.0.254"), 24));
        assert!(!same_network(ip("192.168.0.10"), ip("192.168.1.1"), 24));
        assert!(same_network(ip("10.1.2.3"), ip("10.200.0.1"), 8));
        assert!(same_network(ip("1.2.3.4"), ip("5.6.7.8"), 0));
    }

    #[test]
    fn cleans_text_from_devices() {
        assert_eq!(clean_text("  SSH-2.0-OpenSSH_9.6\r\n", 80), "SSH-2.0-OpenSSH_9.6");
        assert_eq!(clean_text("abcdef", 4), "abc…");
    }
}
