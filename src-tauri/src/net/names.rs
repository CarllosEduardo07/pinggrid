//! Names devices give themselves, besides DNS:
//! - NetBIOS (UDP 137): Windows computers, NAS and printers tell their
//!   computer name and workgroup.
//! - mDNS (UDP 5353): iPhones, Macs, Linux, printers and many smart devices
//!   answer with their "name.local".

use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

#[derive(Debug, Default, PartialEq, Eq)]
pub struct NetBios {
    pub name: Option<String>,
    pub group: Option<String>,
    pub mac: Option<[u8; 6]>,
}

/// A NetBIOS "node status" request for the wildcard name "*".
pub fn netbios_request(id: u16) -> Vec<u8> {
    let mut packet = Vec::with_capacity(50);
    packet.extend_from_slice(&id.to_be_bytes());
    packet.extend_from_slice(&[0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    // The name, 16 bytes, each split into two letters from 'A'.
    packet.push(32);
    let mut name = [0u8; 16];
    name[0] = b'*';
    for byte in name {
        packet.push(b'A' + (byte >> 4));
        packet.push(b'A' + (byte & 0x0F));
    }
    packet.push(0);
    packet.extend_from_slice(&[0x00, 0x21, 0x00, 0x01]);
    packet
}

/// Moves past a DNS-style name, following no pointers. None if it runs out.
fn skip_name(packet: &[u8], mut at: usize) -> Option<usize> {
    for _ in 0..128 {
        let length = *packet.get(at)? as usize;
        if length == 0 {
            return Some(at + 1);
        }
        if length & 0xC0 == 0xC0 {
            return Some(at + 2);
        }
        at += 1 + length;
    }
    None
}

pub fn parse_netbios(packet: &[u8]) -> Option<NetBios> {
    // Header, then the name asked about, then type, class, ttl and length.
    let at = skip_name(packet, 12)? + 10;
    let count = *packet.get(at)? as usize;
    let mut result = NetBios::default();
    let names = at + 1;
    for i in 0..count {
        let entry = packet.get(names + i * 18..names + i * 18 + 18)?;
        let text = String::from_utf8_lossy(&entry[..15]).trim_end().to_string();
        let suffix = entry[15];
        let group = u16::from_be_bytes([entry[16], entry[17]]) & 0x8000 != 0;
        if text.is_empty() || suffix != 0 {
            continue;
        }
        if group {
            result.group.get_or_insert(text);
        } else {
            result.name.get_or_insert(text);
        }
    }
    let mac_at = names + count * 18;
    if let Some(mac) = packet.get(mac_at..mac_at + 6) {
        let mac: [u8; 6] = mac.try_into().unwrap();
        if mac != [0; 6] {
            result.mac = Some(mac);
        }
    }
    (result.name.is_some() || result.group.is_some()).then_some(result)
}

/// Sends one question and waits for the device's answer.
fn ask(target: SocketAddr, packet: &[u8], timeout_ms: u64) -> Option<Vec<u8>> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.send_to(packet, target).ok()?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut buffer = [0u8; 2048];
    loop {
        let left = deadline.checked_duration_since(Instant::now()).filter(|d| !d.is_zero())?;
        socket.set_read_timeout(Some(left)).ok()?;
        let (size, from) = socket.recv_from(&mut buffer).ok()?;
        if from.ip() == target.ip() {
            return Some(buffer[..size].to_vec());
        }
    }
}

pub fn netbios(ip: Ipv4Addr, timeout_ms: u64) -> Option<NetBios> {
    let answer = ask(SocketAddr::from((ip, 137)), &netbios_request(0x5047), timeout_ms)?;
    parse_netbios(&answer)
}

/// A question for the name of an address ("4.3.2.1.in-addr.arpa", PTR).
pub fn mdns_request(ip: Ipv4Addr, id: u16) -> Vec<u8> {
    let mut packet = Vec::with_capacity(48);
    packet.extend_from_slice(&id.to_be_bytes());
    packet.extend_from_slice(&[0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    let [a, b, c, d] = ip.octets();
    for label in [d.to_string(), c.to_string(), b.to_string(), a.to_string(), "in-addr".into(), "arpa".into()] {
        packet.push(label.len() as u8);
        packet.extend_from_slice(label.as_bytes());
    }
    packet.push(0);
    packet.extend_from_slice(&[0x00, 0x0C, 0x00, 0x01]);
    packet
}

/// Reads a name that may point back into the packet.
fn read_name(packet: &[u8], mut at: usize) -> Option<String> {
    let mut labels = Vec::new();
    for _ in 0..64 {
        let length = *packet.get(at)? as usize;
        if length == 0 {
            return Some(labels.join("."));
        }
        if length & 0xC0 == 0xC0 {
            at = (length & 0x3F) << 8 | *packet.get(at + 1)? as usize;
            continue;
        }
        labels.push(String::from_utf8_lossy(packet.get(at + 1..at + 1 + length)?).into_owned());
        at += 1 + length;
    }
    None
}

/// The first PTR answer: the device's own name, without ".local".
pub fn parse_mdns(packet: &[u8]) -> Option<String> {
    let questions = u16::from_be_bytes([*packet.get(4)?, *packet.get(5)?]);
    let answers = u16::from_be_bytes([*packet.get(6)?, *packet.get(7)?]);
    let mut at = 12;
    for _ in 0..questions {
        at = skip_name(packet, at)? + 4;
    }
    for _ in 0..answers {
        at = skip_name(packet, at)?;
        let kind = u16::from_be_bytes([*packet.get(at)?, *packet.get(at + 1)?]);
        let length = u16::from_be_bytes([*packet.get(at + 8)?, *packet.get(at + 9)?]) as usize;
        let data = at + 10;
        if kind == 12 {
            let name = read_name(packet, data)?;
            let name = name.trim_end_matches('.').trim_end_matches(".local");
            return (!name.is_empty()).then(|| name.to_string());
        }
        at = data + length;
    }
    None
}

/// Asks the device itself on port 5353. Devices answer a question from
/// another port straight back to it (RFC 6762, section 6.7).
pub fn mdns(ip: Ipv4Addr, timeout_ms: u64) -> Option<String> {
    let answer = ask(SocketAddr::from((ip, 5353)), &mdns_request(ip, 0x5047), timeout_ms)?;
    parse_mdns(&answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asks_for_every_netbios_name() {
        let packet = netbios_request(7);
        assert_eq!(packet.len(), 50);
        assert_eq!(&packet[13..17], b"CKAA");
        assert_eq!(&packet[46..], &[0, 0x21, 0, 1]);
    }

    #[test]
    fn reads_a_netbios_answer() {
        let mut packet = vec![0x50, 0x47, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0];
        packet.extend_from_slice(&netbios_request(0)[12..46]);
        packet.extend_from_slice(&[0, 0x21, 0, 1, 0, 0, 0, 0, 0, 0]);
        let entry = |name: &str, suffix: u8, flags: u16| {
            let mut bytes = format!("{name:<15}").into_bytes();
            bytes.push(suffix);
            bytes.extend_from_slice(&flags.to_be_bytes());
            bytes
        };
        packet.push(3);
        packet.extend(entry("DESKTOP-ED", 0x20, 0x0400));
        packet.extend(entry("DESKTOP-ED", 0x00, 0x0400));
        packet.extend(entry("WORKGROUP", 0x00, 0x8400));
        packet.extend_from_slice(&[0x3c, 0x52, 0x82, 1, 2, 3]);
        let answer = parse_netbios(&packet).unwrap();
        assert_eq!(answer.name.as_deref(), Some("DESKTOP-ED"));
        assert_eq!(answer.group.as_deref(), Some("WORKGROUP"));
        assert_eq!(answer.mac, Some([0x3c, 0x52, 0x82, 1, 2, 3]));
        assert_eq!(parse_netbios(&packet[..40]), None);
    }

    #[test]
    fn reads_an_mdns_answer_with_pointers() {
        let ip: Ipv4Addr = "192.168.0.33".parse().unwrap();
        let mut packet = mdns_request(ip, 9);
        packet[2] = 0x84;
        packet[7] = 1;
        // The answer's name points back at the question (offset 12).
        packet.extend_from_slice(&[0xC0, 12, 0, 12, 0, 1, 0, 0, 0, 120]);
        let name: &[u8] = b"\x0diPhone-Carlos\x05local\x00";
        packet.extend_from_slice(&(name.len() as u16).to_be_bytes());
        packet.extend_from_slice(name);
        assert_eq!(parse_mdns(&packet).as_deref(), Some("iPhone-Carlos"));
        assert_eq!(parse_mdns(&packet[..20]), None);
    }

    #[test]
    fn never_loops_on_a_broken_pointer() {
        let mut packet = vec![0u8; 12];
        packet.extend_from_slice(&[0xC0, 12]);
        assert_eq!(read_name(&packet, 12), None);
    }
}
