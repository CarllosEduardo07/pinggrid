//! One ICMP echo through the Windows IP Helper API (no admin rights needed),
//! one TCP connection for addresses with a port, and the probes of a trace.

use std::ffi::c_void;
use std::io::ErrorKind;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream, ToSocketAddrs};
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use socket2::{Domain, Socket, Type};
use windows_sys::Win32::Foundation::{GetLastError, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    Icmp6CreateFile, Icmp6SendEcho2, IcmpCloseHandle, IcmpCreateFile, IcmpSendEcho, IcmpSendEcho2Ex,
    ICMPV6_ECHO_REPLY_LH, ICMP_ECHO_REPLY, IP_OPTION_INFORMATION,
};
use windows_sys::Win32::Networking::WinSock::{
    GetNameInfoW, WSAStartup, AF_INET, AF_INET6, NI_NAMEREQD, SOCKADDR, SOCKADDR_IN, SOCKADDR_IN6,
};

const PAYLOAD: &[u8; 32] = b"abcdefghijklmnopqrstuvwabcdefghi";
/// The TTL Windows uses for its own pings.
const DEFAULT_TTL: u8 = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Ok,
    Timeout,
    Net,
    Host,
    Ttl,
    Dns,
    /// The host answered, but nothing listens on the port.
    Refused,
    /// A web address answered with an error status, 400 or above.
    Http,
    /// The secure connection to a web address failed, often its certificate.
    Tls,
    Error,
}

#[derive(Clone, Debug)]
pub struct Reply {
    pub kind: Kind,
    pub from: Option<IpAddr>,
    pub ms: u32,
    pub ttl: Option<u8>,
    /// The HTTP status, for web addresses.
    pub status: Option<u16>,
}

impl Reply {
    pub fn failed(kind: Kind) -> Self {
        Reply { kind, from: None, ms: 0, ttl: None, status: None }
    }
}

/// Joins an address and the address of this computer it goes out from:
/// "8.8.8.8 via 192.168.7.10".
pub const VIA: &str = " via ";

/// Splits "8.8.8.8 via 192.168.7.10" into where the ping goes and where it
/// leaves from.
pub fn split_source(address: &str) -> (&str, Option<IpAddr>) {
    match address.rsplit_once(VIA) {
        Some((base, source)) => match source.trim().parse() {
            Ok(source) => (base.trim_end(), Some(source)),
            Err(_) => (address, None),
        },
        None => (address, None),
    }
}

/// Web addresses are checked with a request instead of a ping.
pub fn is_web(address: &str) -> bool {
    address.starts_with("http://") || address.starts_with("https://")
}

/// The host of any address: plain, with a port, or a web address.
pub fn host_of(address: &str) -> &str {
    let address = split_source(address).0;
    let rest = address.strip_prefix("http://").or_else(|| address.strip_prefix("https://"));
    let Some(rest) = rest else { return split_port(address).0 };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    let authority = authority.rsplit_once('@').map_or(authority, |(_, host)| host);
    split_port(authority).0
}

/// Splits `host:port` and `[v6]:port`. A plain IPv6 address has no port.
pub fn split_port(address: &str) -> (&str, Option<u16>) {
    let address = split_source(address).0;
    if let Some(rest) = address.strip_prefix('[') {
        if let Some((host, port)) = rest.split_once("]:") {
            return (host, port.parse().ok().filter(|p| *p > 0));
        }
        return (rest.trim_end_matches(']'), None);
    }
    match address.split_once(':') {
        Some((host, port)) if !port.contains(':') => (host, port.parse().ok().filter(|p| *p > 0)),
        _ => (address, None),
    }
}

/// Resolves a host name, preferring IPv4. With a source, only to addresses it
/// can reach: IPv4 from IPv4, IPv6 from IPv6.
pub fn resolve_for(host: &str, source: Option<IpAddr>) -> Option<IpAddr> {
    let fits = |ip: &IpAddr| source.is_none_or(|s| s.is_ipv4() == ip.is_ipv4());
    if let Ok(ip) = host.parse() {
        return Some(ip).filter(fits);
    }
    let found: Vec<IpAddr> = (host, 0).to_socket_addrs().ok()?.map(|a| a.ip()).filter(fits).collect();
    found.iter().find(|ip| ip.is_ipv4()).or(found.first()).copied()
}

/// This computer's address a packet to `target` leaves from. Nothing is
/// sent: Windows only looks at its routes.
pub fn local_for(target: IpAddr, source: Option<IpAddr>) -> Option<IpAddr> {
    if source.is_some() {
        return source;
    }
    let any: SocketAddr = if target.is_ipv4() { (Ipv4Addr::UNSPECIFIED, 0).into() } else { (Ipv6Addr::UNSPECIFIED, 0).into() };
    let socket = std::net::UdpSocket::bind(any).ok()?;
    socket.connect(SocketAddr::new(target, 53)).ok()?;
    socket.local_addr().ok().map(|a| a.ip()).filter(|ip| !ip.is_unspecified())
}

fn kind_from_status(status: u32) -> Kind {
    match status {
        0 => Kind::Ok,
        // 1231: no way there from the source; 1214: the source is not on this
        // computer now, such as a cable that was unplugged.
        11002 | 1231 | 1214 => Kind::Net,
        // Host, protocol and port unreachable.
        1232 | 11003..=11005 => Kind::Host,
        11010 => Kind::Timeout,
        11013 | 11014 => Kind::Ttl,
        _ => Kind::Error,
    }
}

struct IcmpHandle(HANDLE);

impl Drop for IcmpHandle {
    fn drop(&mut self) {
        unsafe { IcmpCloseHandle(self.0) };
    }
}

/// Sends one echo request and blocks until the reply or the timeout.
pub fn echo(ip: IpAddr, timeout_ms: u32) -> Reply {
    echo_from(ip, None, timeout_ms)
}

/// As `echo`, leaving from one of this computer's addresses. With none,
/// Windows picks the one its routes point to.
pub fn echo_from(ip: IpAddr, source: Option<IpAddr>, timeout_ms: u32) -> Reply {
    probe(ip, source, DEFAULT_TTL, timeout_ms)
}

/// An echo that dies after `ttl` routers. The router where it died answers,
/// with `Kind::Ttl`, which is how a trace finds the way to a host.
pub fn probe(ip: IpAddr, source: Option<IpAddr>, ttl: u8, timeout_ms: u32) -> Reply {
    let mut options = IP_OPTION_INFORMATION { Ttl: ttl, Tos: 0, Flags: 0, OptionsSize: 0, OptionsData: null_mut() };
    match (ip, source) {
        (IpAddr::V4(to), None) => echo_v4(to, None, &mut options, timeout_ms),
        (IpAddr::V6(to), None) => echo_v6(to, None, &mut options, timeout_ms),
        (IpAddr::V4(to), Some(IpAddr::V4(from))) => echo_v4(to, Some(from), &mut options, timeout_ms),
        (IpAddr::V6(to), Some(IpAddr::V6(from))) => echo_v6(to, Some(from), &mut options, timeout_ms),
        // An IPv4 source cannot reach an IPv6 address, or the other way.
        _ => Reply::failed(Kind::Net),
    }
}

fn echo_v4(ip: Ipv4Addr, source: Option<Ipv4Addr>, options: &mut IP_OPTION_INFORMATION, timeout_ms: u32) -> Reply {
    unsafe {
        let raw = IcmpCreateFile();
        if raw == INVALID_HANDLE_VALUE {
            return Reply::failed(Kind::Error);
        }
        let handle = IcmpHandle(raw);
        // u64 storage keeps the buffer aligned for ICMP_ECHO_REPLY.
        let mut buffer = [0u64; 64];
        let (data, size) = (PAYLOAD.as_ptr() as *const c_void, PAYLOAD.len() as u16);
        let (reply, room) = (buffer.as_mut_ptr() as *mut c_void, std::mem::size_of_val(&buffer) as u32);
        let to = u32::from_ne_bytes(ip.octets());
        let count = match source {
            None => IcmpSendEcho(handle.0, to, data, size, options, reply, room, timeout_ms),
            Some(from) => {
                let from = u32::from_ne_bytes(from.octets());
                IcmpSendEcho2Ex(handle.0, null_mut(), None, null(), from, to, data, size, options, reply, room, timeout_ms)
            }
        };
        if count == 0 {
            return Reply::failed(kind_from_status(GetLastError()));
        }
        let reply = &*(buffer.as_ptr() as *const ICMP_ECHO_REPLY);
        let kind = kind_from_status(reply.Status);
        Reply {
            kind,
            from: Some(IpAddr::V4(Ipv4Addr::from(reply.Address.to_ne_bytes()))),
            ms: reply.RoundTripTime,
            ttl: (kind == Kind::Ok).then_some(reply.Options.Ttl),
            status: None,
        }
    }
}

fn echo_v6(ip: Ipv6Addr, from: Option<Ipv6Addr>, options: &mut IP_OPTION_INFORMATION, timeout_ms: u32) -> Reply {
    unsafe {
        let raw = Icmp6CreateFile();
        if raw == INVALID_HANDLE_VALUE {
            return Reply::failed(Kind::Error);
        }
        let handle = IcmpHandle(raw);
        let mut source: SOCKADDR_IN6 = std::mem::zeroed();
        source.sin6_family = AF_INET6;
        if let Some(from) = from {
            source.sin6_addr.u.Byte = from.octets();
        }
        let mut target: SOCKADDR_IN6 = std::mem::zeroed();
        target.sin6_family = AF_INET6;
        target.sin6_addr.u.Byte = ip.octets();
        let mut buffer = [0u64; 64];
        let count = Icmp6SendEcho2(
            handle.0,
            null_mut(),
            None,
            null(),
            &source,
            &target,
            PAYLOAD.as_ptr() as *const c_void,
            PAYLOAD.len() as u16,
            options,
            buffer.as_mut_ptr() as *mut c_void,
            std::mem::size_of_val(&buffer) as u32,
            timeout_ms,
        );
        if count == 0 {
            return Reply::failed(kind_from_status(GetLastError()));
        }
        let reply = &*(buffer.as_ptr() as *const ICMPV6_ECHO_REPLY_LH);
        // The words are stored in network order, as they arrived.
        let mut octets = [0u8; 16];
        // The struct is packed: copy the field out before reading it.
        let words = reply.Address.sin6_addr;
        for (i, word) in words.iter().enumerate() {
            octets[i * 2..i * 2 + 2].copy_from_slice(&word.to_ne_bytes());
        }
        Reply {
            kind: kind_from_status(reply.Status),
            from: Some(IpAddr::V6(Ipv6Addr::from(octets))),
            ms: reply.RoundTripTime,
            ttl: None,
            status: None,
        }
    }
}

/// The DNS name of an address, if it has one. Can take a few seconds.
pub fn reverse(ip: IpAddr) -> Option<String> {
    static START: std::sync::Once = std::sync::Once::new();
    START.call_once(|| unsafe {
        let mut data = std::mem::zeroed();
        WSAStartup(0x0202, &mut data);
    });
    let mut name = [0u16; 1025];
    let status = unsafe {
        match ip {
            IpAddr::V4(v4) => {
                let mut address: SOCKADDR_IN = std::mem::zeroed();
                address.sin_family = AF_INET;
                address.sin_addr.S_un.S_addr = u32::from_ne_bytes(v4.octets());
                GetNameInfoW(
                    (&raw const address).cast::<SOCKADDR>(),
                    std::mem::size_of::<SOCKADDR_IN>() as i32,
                    name.as_mut_ptr(),
                    name.len() as u32,
                    null_mut(),
                    0,
                    NI_NAMEREQD as i32,
                )
            }
            IpAddr::V6(v6) => {
                let mut address: SOCKADDR_IN6 = std::mem::zeroed();
                address.sin6_family = AF_INET6;
                address.sin6_addr.u.Byte = v6.octets();
                GetNameInfoW(
                    (&raw const address).cast::<SOCKADDR>(),
                    std::mem::size_of::<SOCKADDR_IN6>() as i32,
                    name.as_mut_ptr(),
                    name.len() as u32,
                    null_mut(),
                    0,
                    NI_NAMEREQD as i32,
                )
            }
        }
    };
    if status != 0 {
        return None;
    }
    let length = name.iter().position(|&c| c == 0).unwrap_or(name.len());
    Some(String::from_utf16_lossy(&name[..length])).filter(|n| !n.is_empty() && n.parse::<IpAddr>().is_err())
}

/// Opens a TCP connection and closes it at once, leaving from the given
/// address of this computer, if any. The time is the handshake.
pub fn connect_from(ip: IpAddr, port: u16, source: Option<IpAddr>, timeout_ms: u32) -> Reply {
    let began = Instant::now();
    let timeout = Duration::from_millis(u64::from(timeout_ms.max(1)));
    let target = SocketAddr::new(ip, port);
    let result = match source {
        None => TcpStream::connect_timeout(&target, timeout).map(drop),
        Some(from) if from.is_ipv4() != ip.is_ipv4() => return Reply::failed(Kind::Net),
        Some(from) => Socket::new(Domain::for_address(target), Type::STREAM, None).and_then(|socket| {
            socket.bind(&SocketAddr::new(from, 0).into())?;
            socket.connect_timeout(&target.into(), timeout)
        }),
    };
    let ms = began.elapsed().as_millis().min(u128::from(u32::MAX)) as u32;
    match result {
        Ok(_) => Reply { kind: Kind::Ok, from: Some(ip), ms, ttl: None, status: None },
        Err(error) => {
            let kind = match error.kind() {
                ErrorKind::ConnectionRefused | ErrorKind::ConnectionReset => Kind::Refused,
                ErrorKind::TimedOut | ErrorKind::WouldBlock => Kind::Timeout,
                ErrorKind::HostUnreachable => Kind::Host,
                ErrorKind::NetworkUnreachable | ErrorKind::AddrNotAvailable => Kind::Net,
                _ => Kind::Error,
            };
            Reply { kind, from: (kind == Kind::Refused).then_some(ip), ms: 0, ttl: None, status: None }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn goes_out_from_the_chosen_address() {
        let local: IpAddr = "127.0.0.1".parse().unwrap();
        let reply = echo_from(local, Some(local), 1000);
        assert_eq!((reply.kind, reply.from), (Kind::Ok, Some(local)));
        // The same reading of the answer as without a source.
        assert_eq!(reply.ttl, echo(local, 1000).ttl);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_eq!(connect_from(local, port, Some(local), 1000).kind, Kind::Ok);
        // This computer does not have this address.
        assert_ne!(echo_from(local, Some("203.0.113.9".parse().unwrap()), 300).kind, Kind::Ok);
        assert_eq!(echo_from("::1".parse().unwrap(), Some(local), 300).kind, Kind::Net);
        assert_eq!(local_for(local, None), Some(local));
    }

    #[test]
    fn splits_where_a_ping_leaves_from() {
        let from: IpAddr = "192.168.7.10".parse().unwrap();
        assert_eq!(split_source("8.8.8.8 via 192.168.7.10"), ("8.8.8.8", Some(from)));
        assert_eq!(split_source("server via nowhere"), ("server via nowhere", None));
        assert_eq!(split_port("server:443 via 192.168.7.10"), ("server", Some(443)));
        assert_eq!(host_of("[::1]:80 via ::1"), "::1");
        assert_eq!(resolve_for("8.8.8.8", Some("::1".parse().unwrap())), None);
    }

    #[test]
    fn loopback_v4_answers() {
        let reply = echo("127.0.0.1".parse().unwrap(), 1000);
        assert_eq!(reply.kind, Kind::Ok);
        assert_eq!(reply.from, Some("127.0.0.1".parse().unwrap()));
        assert!(reply.ttl.is_some());
    }

    #[test]
    fn loopback_v6_answers() {
        let reply = echo("::1".parse().unwrap(), 1000);
        assert_eq!(reply.kind, Kind::Ok);
        assert_eq!(reply.from, Some("::1".parse().unwrap()));
    }

    #[test]
    fn reserved_address_never_answers() {
        // 192.0.2.0/24 is reserved for documentation.
        assert_ne!(echo("192.0.2.1".parse().unwrap(), 300).kind, Kind::Ok);
    }

    #[test]
    fn resolves_literals_and_names() {
        assert_eq!(resolve_for("10.0.0.1", None), Some("10.0.0.1".parse().unwrap()));
        assert!(resolve_for("localhost", None).is_some());
        assert_eq!(resolve_for("does-not-exist.invalid", None), None);
    }

    #[test]
    fn splits_ports() {
        assert_eq!(split_port("10.0.0.1"), ("10.0.0.1", None));
        assert_eq!(split_port("10.0.0.1:443"), ("10.0.0.1", Some(443)));
        assert_eq!(split_port("server:3389"), ("server", Some(3389)));
        assert_eq!(split_port("fe80::1"), ("fe80::1", None));
        assert_eq!(split_port("[::1]:80"), ("::1", Some(80)));
        assert_eq!(split_port("host:0"), ("host", None));
    }

    #[test]
    fn finds_the_host_of_web_addresses() {
        assert!(is_web("https://example.com") && !is_web("example.com:443"));
        assert_eq!(host_of("https://example.com/path?q=1"), "example.com");
        assert_eq!(host_of("http://user@intranet:8080/"), "intranet");
        assert_eq!(host_of("https://[::1]:8443/x"), "::1");
        assert_eq!(host_of("server:3389"), "server");
        assert_eq!(host_of("10.0.0.1"), "10.0.0.1");
    }

    #[test]
    fn connects_to_open_ports_and_spots_closed_ones() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let ip: IpAddr = "127.0.0.1".parse().unwrap();
        assert_eq!(connect_from(ip, port, None, 1000).kind, Kind::Ok);
        drop(listener);
        assert_eq!(connect_from(ip, port, None, 3000).kind, Kind::Refused);
    }

    #[test]
    fn finds_the_name_of_an_address() {
        // Windows always names its own loopback after the computer.
        assert!(reverse("127.0.0.1".parse().unwrap()).is_some_and(|name| !name.is_empty()));
        assert_eq!(reverse("192.0.2.1".parse().unwrap()), None);
    }

    #[test]
    fn a_source_this_computer_lacks_has_no_way_out() {
        let (ip, source) = ("127.0.0.1".parse().unwrap(), "192.0.2.9".parse().ok());
        assert_eq!(echo_from(ip, source, 500).kind, Kind::Net);
        assert_eq!(connect_from(ip, 9, source, 500).kind, Kind::Net);
    }

    #[test]
    fn a_probe_with_room_reaches_the_host() {
        let reply = probe("127.0.0.1".parse().unwrap(), None, 1, 1000);
        assert_eq!(reply.kind, Kind::Ok);
    }
}
