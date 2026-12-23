//! Wake-on-LAN: the "magic packet" that turns on a computer whose network
//! card is set to listen for it.

use std::io;
use std::net::{Ipv4Addr, UdpSocket};

/// Six 0xFF bytes, then the MAC sixteen times.
pub fn packet(mac: &[u8; 6]) -> [u8; 102] {
    let mut packet = [0xFFu8; 102];
    for copy in 0..16 {
        packet[6 + copy * 6..12 + copy * 6].copy_from_slice(mac);
    }
    packet
}

/// Sends the packet to everyone, and to each network's own broadcast
/// address in case the router drops the general one.
pub fn send(mac: &[u8; 6], broadcasts: &[Ipv4Addr]) -> io::Result<()> {
    let socket = UdpSocket::bind("0.0.0.0:0")?;
    socket.set_broadcast(true)?;
    let packet = packet(mac);
    let mut sent = false;
    for target in std::iter::once(Ipv4Addr::BROADCAST).chain(broadcasts.iter().copied()) {
        for port in [9, 7] {
            sent |= socket.send_to(&packet, (target, port)).is_ok();
        }
    }
    if sent {
        Ok(())
    } else {
        Err(io::Error::other("no network took the packet"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_the_magic_packet() {
        let mac = [0x3c, 0x52, 0x82, 1, 2, 3];
        let packet = packet(&mac);
        assert_eq!(&packet[..6], &[0xFF; 6]);
        assert_eq!(&packet[6..12], &mac);
        assert_eq!(&packet[96..], &mac);
    }
}
