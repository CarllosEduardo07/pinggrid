//! Checks TCP ports the way `nmap -sT` does, which needs no administrator:
//! asks the system to connect and reads what came back.
//! - Open: something accepted the connection; a program uses the port.
//! - Closed: the device refused at once; the port is free.
//! - Filtered: nothing came back in time, usually a firewall; unknown.
//!
//! Windows normally tries again for two seconds after a refusal, which would
//! make a free port look like no answer. TCP_NOSYNRETRIES turns that off, so a
//! refusal arrives in milliseconds.

use std::collections::VecDeque;
use std::io::{ErrorKind, Read};
use std::net::{SocketAddr, TcpStream};
use std::os::windows::io::AsRawSocket;
use std::time::{Duration, Instant};

use serde::Serialize;
use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use windows_sys::Win32::Networking::WinSock::{
    setsockopt, WSAPoll, IPPROTO_TCP, POLLERR, POLLHUP, POLLWRNORM, TCP_NOSYNRETRIES, WSAECONNREFUSED,
    WSAEINPROGRESS, WSAENOBUFS, WSAEWOULDBLOCK, WSAPOLLFD,
};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Open,
    Closed,
    Filtered,
}

struct Pending {
    index: usize,
    socket: Socket,
    started: Instant,
}

/// Starts a connection without waiting. Some(state) when it already ended.
fn begin(address: SocketAddr) -> Result<(Socket, Option<State>), ()> {
    let socket = Socket::new(Domain::for_address(address), Type::STREAM, Some(Protocol::TCP)).map_err(|_| ())?;
    socket.set_nonblocking(true).map_err(|_| ())?;
    let once: u32 = 1;
    unsafe {
        setsockopt(
            socket.as_raw_socket() as usize,
            IPPROTO_TCP,
            TCP_NOSYNRETRIES,
            (&raw const once).cast(),
            size_of::<u32>() as i32,
        );
    }
    match socket.connect(&SockAddr::from(address)) {
        Ok(()) => Ok((socket, Some(State::Open))),
        Err(error) => match error.raw_os_error() {
            Some(WSAEWOULDBLOCK | WSAEINPROGRESS) => Ok((socket, None)),
            Some(WSAECONNREFUSED) => Ok((socket, Some(State::Closed))),
            // Out of sockets for a moment: try again later.
            Some(WSAENOBUFS) => Err(()),
            // No route, network down and the like.
            _ => Ok((socket, Some(State::Filtered))),
        },
    }
}

/// Tries every address, `in_flight` at a time. `on_result` gets the index of
/// each address with its state and how long it took.
pub fn scan(
    targets: &[SocketAddr],
    timeout_ms: u64,
    in_flight: usize,
    keep_going: &dyn Fn() -> bool,
    on_result: &mut dyn FnMut(usize, State, u32),
) {
    let timeout = Duration::from_millis(timeout_ms);
    let mut waiting: VecDeque<usize> = (0..targets.len()).collect();
    let mut pending: Vec<Pending> = Vec::with_capacity(in_flight);
    let mut limit = in_flight.max(1);
    let mut fds: Vec<WSAPOLLFD> = Vec::with_capacity(in_flight);
    while keep_going() {
        while pending.len() < limit {
            let Some(index) = waiting.pop_front() else { break };
            match begin(targets[index]) {
                Ok((_, Some(state))) => on_result(index, state, 0),
                Ok((socket, None)) => pending.push(Pending { index, socket, started: Instant::now() }),
                Err(()) => {
                    waiting.push_front(index);
                    limit = (pending.len() / 2).max(8);
                    break;
                }
            }
        }
        if pending.is_empty() {
            if waiting.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }
        fds.clear();
        fds.extend(pending.iter().map(|p| WSAPOLLFD {
            fd: p.socket.as_raw_socket() as usize,
            events: POLLWRNORM,
            revents: 0,
        }));
        unsafe { WSAPoll(fds.as_mut_ptr(), fds.len() as u32, 15) };
        for i in (0..pending.len()).rev() {
            let events = fds[i].revents;
            let elapsed = pending[i].started.elapsed();
            let state = if events & (POLLERR | POLLHUP) != 0 {
                match pending[i].socket.take_error() {
                    Ok(Some(error)) if error.raw_os_error() == Some(WSAECONNREFUSED) => State::Closed,
                    _ => State::Filtered,
                }
            } else if events & POLLWRNORM != 0 {
                match pending[i].socket.take_error() {
                    Ok(None) => State::Open,
                    Ok(Some(error)) if error.raw_os_error() == Some(WSAECONNREFUSED) => State::Closed,
                    _ => State::Filtered,
                }
            } else if elapsed >= timeout {
                State::Filtered
            } else {
                continue;
            };
            let done = pending.swap_remove(i);
            on_result(done.index, state, elapsed.as_millis().min(u128::from(u32::MAX)) as u32);
        }
    }
}

/// The first thing a service says when connected to, for SSH, FTP, mail,
/// VNC, MySQL and others that speak first. None if it stays quiet.
pub fn banner(address: SocketAddr, timeout_ms: u64) -> Option<String> {
    let timeout = Duration::from_millis(timeout_ms);
    let mut stream = TcpStream::connect_timeout(&address, timeout).ok()?;
    stream.set_read_timeout(Some(timeout)).ok()?;
    let mut buffer = [0u8; 512];
    let size = match stream.read(&mut buffer) {
        Ok(size) if size > 0 => size,
        Ok(_) => return None,
        Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => return None,
        Err(_) => return None,
    };
    let bytes = &buffer[..size];
    // MySQL starts with a binary greeting holding its version: a 3-byte
    // length, sequence 0, then protocol 10.
    if size > 6 && bytes[3] == 0 && bytes[4] == 10 {
        let version: Vec<u8> = bytes[5..].iter().take_while(|&&b| b != 0).copied().collect();
        if !version.is_empty() && version.iter().all(|b| b.is_ascii_graphic()) {
            return Some(format!("MySQL {}", String::from_utf8_lossy(&version)));
        }
    }
    let text = String::from_utf8_lossy(bytes);
    let line = text.lines().find(|l| !l.trim().is_empty())?;
    let line = super::clean_text(line, 120);
    let printable = line.chars().filter(|c| c.is_alphanumeric() || c.is_ascii_punctuation() || *c == ' ').count();
    (printable * 10 >= line.chars().count() * 8 && !line.is_empty()).then_some(line)
}

/// What a banner says the service is, when the port number does not.
pub fn service_of_banner(banner: &str) -> Option<&'static str> {
    let upper = banner.to_ascii_uppercase();
    Some(match () {
        _ if upper.starts_with("SSH-") => "ssh",
        _ if upper.starts_with("RFB ") => "vnc",
        _ if upper.starts_with("HTTP/") => "http",
        _ if upper.starts_with("MYSQL") => "mysql",
        _ if upper.starts_with("+OK") => "pop3",
        _ if upper.starts_with("* OK") => "imap",
        _ if upper.starts_with("220") && upper.contains("FTP") => "ftp",
        _ if upper.starts_with("220") && (upper.contains("SMTP") || upper.contains("MAIL")) => "smtp",
        _ => return None,
    })
}

/// The 100 or so ports most worth a quick look: remote access, sharing,
/// web panels, printers, cameras, databases and home devices.
pub const QUICK: &[u16] = &[
    21, 22, 23, 25, 53, 80, 81, 88, 110, 111, 135, 139, 143, 389, 443, 445, 465, 515, 548, 554, 587, 631,
    636, 873, 902, 990, 993, 995, 1080, 1194, 1433, 1521, 1723, 1883, 2049, 2082, 2083, 2222, 2375, 3000,
    3128, 3268, 3306, 3389, 4899, 5000, 5001, 5060, 5222, 5357, 5432, 5555, 5601, 5672, 5800, 5900, 5901,
    5938, 5985, 5986, 6379, 6443, 7000, 7070, 7547, 8000, 8008, 8009, 8080, 8081, 8086, 8088, 8123, 8291,
    8443, 8554, 8728, 8883, 8888, 9000, 9090, 9091, 9100, 9200, 9443, 10000, 10050, 11211, 15672, 16992,
    25565, 27017, 32400, 34567, 37777, 49152, 51413, 62078,
];

/// Known ports above 1024, added to 1-1024 for the "common" check.
const EXTRA: &[u16] = &[
    1025, 1026, 1027, 1080, 1194, 1241, 1311, 1433, 1434, 1521, 1604, 1701, 1723, 1755, 1812, 1883, 1900,
    2000, 2001, 2049, 2082, 2083, 2086, 2087, 2095, 2096, 2121, 2181, 2222, 2375, 2376, 2379, 2380, 2483,
    2484, 3000, 3001, 3050, 3128, 3260, 3268, 3269, 3283, 3306, 3333, 3389, 3390, 3478, 3483, 3689, 3690,
    3702, 4000, 4040, 4369, 4443, 4444, 4505, 4506, 4567, 4711, 4712, 4730, 4848, 4899, 5000, 5001, 5005,
    5009, 5050, 5060, 5061, 5222, 5223, 5228, 5353, 5357, 5400, 5432, 5500, 5555, 5601, 5631, 5632, 5666,
    5672, 5800, 5801, 5900, 5901, 5902, 5903, 5938, 5984, 5985, 5986, 6000, 6001, 6379, 6443, 6514, 6566,
    6646, 6666, 6667, 6881, 7000, 7001, 7070, 7077, 7443, 7474, 7547, 7676, 7777, 8000, 8001, 8008, 8009,
    8010, 8020, 8042, 8060, 8069, 8080, 8081, 8082, 8083, 8086, 8087, 8088, 8089, 8090, 8091, 8096, 8123,
    8181, 8200, 8222, 8291, 8333, 8384, 8400, 8443, 8444, 8500, 8554, 8600, 8728, 8729, 8800, 8834, 8843,
    8880, 8883, 8888, 8889, 8983, 9000, 9001, 9002, 9042, 9043, 9050, 9080, 9090, 9091, 9092, 9100, 9200,
    9300, 9418, 9443, 9500, 9600, 9800, 9876, 9999, 10000, 10001, 10050, 10051, 10250, 10443, 11211,
    12345, 15672, 16992, 16993, 17500, 18080, 19999, 20000, 25565, 27015, 27017, 28017, 32400, 32469,
    34567, 37777, 49152, 49153, 49154, 50000, 50070, 51413, 52869, 55443, 60000, 62078,
];

/// Ports looked at while finding devices: enough to tell what a device is
/// and which buttons (site, remote desktop, shared folders) make sense.
pub const SERVICES: &[u16] = &[
    21, 22, 23, 53, 80, 135, 139, 443, 445, 515, 548, 554, 631, 1883, 3389, 4899, 5000, 5001, 5555, 5900,
    5938, 7547, 8000, 8008, 8009, 8080, 8291, 8443, 9100, 32400, 34567, 37777, 62078,
];

/// Reads "80, 443, 8000-8100". None if any part is not a port or a range.
pub fn parse_list(text: &str) -> Option<Vec<u16>> {
    let mut ports = Vec::new();
    for part in text.split([',', ';', ' ', '\n']).map(str::trim).filter(|p| !p.is_empty()) {
        let (first, last) = match part.split_once('-') {
            Some((a, b)) => (a.trim().parse::<u16>().ok()?, b.trim().parse::<u16>().ok()?),
            None => {
                let port = part.parse::<u16>().ok()?;
                (port, port)
            }
        };
        if first == 0 || last < first {
            return None;
        }
        ports.extend(first..=last);
    }
    ports.sort_unstable();
    ports.dedup();
    (!ports.is_empty()).then_some(ports)
}

/// "quick", "common", "all", or a list such as "80,443,8000-8100".
pub fn profile(spec: &str) -> Option<Vec<u16>> {
    match spec {
        "quick" => Some(QUICK.to_vec()),
        "common" => {
            let mut ports: Vec<u16> = (1..=1024).chain(EXTRA.iter().copied()).collect();
            ports.sort_unstable();
            ports.dedup();
            Some(ports)
        }
        "all" => Some((1..=65535).collect()),
        custom => parse_list(custom),
    }
}

/// How many devices to check at once: few ports leave room for many devices,
/// with about a thousand connections open in all.
pub fn hosts_together(hosts: usize, ports: usize) -> usize {
    (1024 / ports.max(1)).clamp(4, 64).min(hosts.max(1))
}

/// The usual service on a port. Names follow the IANA registry where it
/// has one; others are what devices actually run there.
pub fn service(port: u16) -> Option<&'static str> {
    Some(match port {
        20 => "ftp-data",
        21 => "ftp",
        22 | 2222 => "ssh",
        23 => "telnet",
        25 => "smtp",
        37 => "time",
        43 => "whois",
        49 => "tacacs",
        53 => "dns",
        67 | 68 => "dhcp",
        69 => "tftp",
        79 => "finger",
        80 | 81 | 82 | 8000 | 8001 | 8008 | 8081 | 8082 | 8083 | 8088 | 8090 | 8888 | 3000 | 3001 | 9000 | 9080 => {
            "http"
        }
        88 => "kerberos",
        102 => "s7comm",
        104 => "dicom",
        110 => "pop3",
        111 => "rpcbind",
        113 => "ident",
        119 => "nntp",
        123 => "ntp",
        135 => "msrpc",
        137 => "netbios-ns",
        138 => "netbios-dgm",
        139 => "netbios-ssn",
        143 => "imap",
        161 => "snmp",
        162 => "snmptrap",
        179 => "bgp",
        194 | 6666 | 6667 => "irc",
        389 => "ldap",
        427 => "svrloc",
        443 | 4443 | 8443 | 9443 | 10443 | 7443 | 8843 => "https",
        445 => "microsoft-ds",
        465 => "smtps",
        500 => "isakmp",
        502 => "modbus",
        513 => "rlogin",
        514 => "shell",
        515 => "printer",
        520 => "rip",
        548 => "afp",
        554 | 8554 | 7070 => "rtsp",
        587 => "submission",
        593 => "http-rpc-epmap",
        623 => "ipmi",
        631 => "ipp",
        636 => "ldaps",
        873 => "rsync",
        902 => "vmware-auth",
        989 => "ftps-data",
        990 => "ftps",
        993 => "imaps",
        995 => "pop3s",
        1080 => "socks",
        1194 => "openvpn",
        1433 => "ms-sql",
        1434 => "ms-sql-m",
        1521 => "oracle",
        1701 => "l2tp",
        1723 => "pptp",
        1812 => "radius",
        1883 => "mqtt",
        1900 => "upnp",
        2000 => "cisco-sccp",
        2049 => "nfs",
        2082 | 2083 => "cpanel",
        2121 => "ftp",
        2181 => "zookeeper",
        2375 | 2376 => "docker",
        2379 | 2380 => "etcd",
        3128 => "squid",
        3260 => "iscsi",
        3268 | 3269 => "ldap-gc",
        3306 => "mysql",
        3389 | 3390 => "ms-wbt-server",
        3478 => "stun",
        3689 => "daap",
        3690 => "svn",
        3702 => "ws-discovery",
        4369 => "epmd",
        4899 => "radmin",
        5000 => "upnp-http",
        5001 => "https-alt",
        5060 => "sip",
        5061 => "sips",
        5222 | 5223 => "xmpp",
        5353 => "mdns",
        5357 => "wsdapi",
        5432 => "postgresql",
        5555 => "adb",
        5601 => "kibana",
        5631 | 5632 => "pcanywhere",
        5672 => "amqp",
        5800 | 5801 => "vnc-http",
        5900..=5903 => "vnc",
        5938 => "teamviewer",
        5984 => "couchdb",
        5985 => "winrm",
        5986 => "winrm-https",
        6000 | 6001 => "x11",
        6379 => "redis",
        6443 => "kubernetes",
        6881 | 51413 => "bittorrent",
        7547 => "cwmp",
        8009 => "ajp13",
        8080 => "http-proxy",
        8086 => "influxdb",
        8123 => "home-assistant",
        8291 => "winbox",
        8728 | 8729 => "mikrotik-api",
        8883 => "mqtt-tls",
        9091 => "transmission",
        9100 => "jetdirect",
        9200 | 9300 => "elasticsearch",
        9418 => "git",
        10000 => "webmin",
        10050 | 10051 => "zabbix",
        10250 => "kubelet",
        11211 => "memcached",
        15672 => "rabbitmq",
        16992 | 16993 => "intel-amt",
        17500 => "dropbox",
        25565 => "minecraft",
        27015 => "steam",
        27017 | 28017 => "mongodb",
        32400 => "plex",
        34567 => "dvr",
        37777 => "dahua-dvr",
        49152..=49154 => "upnp",
        62078 => "iphone-sync",
        _ => return None,
    })
}

/// Lists like [80, 81, 82, 90] as [[80, 82], [90, 90]].
pub fn ranges(ports: &[u16]) -> Vec<[u16; 2]> {
    let mut out: Vec<[u16; 2]> = Vec::new();
    for &port in ports {
        match out.last_mut() {
            Some(last) if u32::from(last[1]) + 1 == u32::from(port) => last[1] = port,
            _ => out.push([port, port]),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn tells_open_from_closed_quickly() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let open = listener.local_addr().unwrap();
        let free = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        let targets = [open, free];
        let mut states = [None, None];
        let began = Instant::now();
        scan(&targets, 3000, 16, &|| true, &mut |i, state, _| states[i] = Some(state));
        assert_eq!(states, [Some(State::Open), Some(State::Closed)]);
        // Without TCP_NOSYNRETRIES a refusal takes about two seconds.
        assert!(began.elapsed() < Duration::from_millis(1000), "{:?}", began.elapsed());
    }

    #[test]
    fn gives_up_on_silence() {
        // TEST-NET-1: nothing ever answers.
        let targets: Vec<SocketAddr> = (1..=4).map(|p| SocketAddr::from(([192, 0, 2, 1], p))).collect();
        let mut seen = Vec::new();
        scan(&targets, 300, 2, &|| true, &mut |i, state, _| seen.push((i, state)));
        seen.sort_by_key(|(i, _)| *i);
        assert_eq!(seen.iter().map(|(_, s)| *s).collect::<Vec<_>>(), vec![State::Filtered; 4]);
    }

    #[test]
    fn stops_when_asked() {
        let targets = [SocketAddr::from(([192, 0, 2, 1], 80))];
        let mut seen = 0;
        scan(&targets, 3000, 1, &|| false, &mut |_, _, _| seen += 1);
        assert_eq!(seen, 0);
    }

    #[test]
    fn reads_port_lists() {
        assert_eq!(parse_list("443, 80 8000-8002"), Some(vec![80, 443, 8000, 8001, 8002]));
        assert_eq!(parse_list("80,80"), Some(vec![80]));
        assert_eq!(parse_list("0"), None);
        assert_eq!(parse_list("90-80"), None);
        assert_eq!(parse_list("70000"), None);
        assert_eq!(parse_list("http"), None);
        assert_eq!(parse_list(""), None);
        assert_eq!(profile("all").unwrap().len(), 65535);
        let common = profile("common").unwrap();
        assert!(common.len() > 1100 && common.windows(2).all(|w| w[0] < w[1]));
        assert!(QUICK.windows(2).all(|w| w[0] < w[1]), "QUICK must stay sorted");
        // The interface shows these counts: keep portCount in src/netmodel.ts in step.
        assert_eq!((QUICK.len(), common.len()), (98, 1235));
    }

    #[test]
    fn checks_many_devices_at_once_when_ports_are_few() {
        assert_eq!(hosts_together(254, 1), 64);
        assert_eq!(hosts_together(254, 98), 10);
        assert_eq!(hosts_together(254, 65535), 4);
        assert_eq!(hosts_together(3, 1), 3);
        assert_eq!(hosts_together(0, 0), 1);
    }

    #[test]
    fn groups_ports_in_ranges() {
        assert_eq!(ranges(&[80, 81, 82, 90, 65535]), vec![[80, 82], [90, 90], [65535, 65535]]);
        assert_eq!(ranges(&[]), Vec::<[u16; 2]>::new());
    }

    #[test]
    fn knows_services_by_port_and_by_banner() {
        assert_eq!(service(3389), Some("ms-wbt-server"));
        assert_eq!(service(9100), Some("jetdirect"));
        assert_eq!(service(4), None);
        assert_eq!(service_of_banner("SSH-2.0-OpenSSH_9.6"), Some("ssh"));
        assert_eq!(service_of_banner("220 ProFTPD Server"), Some("ftp"));
        assert_eq!(service_of_banner("hello"), None);
    }

    #[test]
    fn reads_what_a_service_says_first() {
        use std::io::Write;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.write_all(b"SSH-2.0-OpenSSH_9.6\r\n").unwrap();
            std::thread::sleep(Duration::from_millis(200));
        });
        assert_eq!(banner(address, 2000).as_deref(), Some("SSH-2.0-OpenSSH_9.6"));
    }

    /// Checks the ports of the gateway and prints the time each profile takes:
    /// cargo test times_profiles_on_the_gateway -- --ignored --nocapture
    #[test]
    #[ignore]
    fn times_profiles_on_the_gateway() {
        let gateway = crate::net::adapters::list().into_iter().find_map(|n| n.gateway).unwrap();
        for spec in ["quick", "common", "all"] {
            let list = profile(spec).unwrap();
            let targets: Vec<SocketAddr> = list.iter().map(|&p| (gateway, p).into()).collect();
            let mut counts = [0usize; 3];
            let mut open = Vec::new();
            let began = Instant::now();
            scan(&targets, 700, 1024, &|| true, &mut |i, state, _| {
                counts[state as usize] += 1;
                if state == State::Open {
                    open.push(list[i]);
                }
            });
            open.sort_unstable();
            println!("{spec}: {} ports in {:?}; open {open:?}, closed {}, filtered {}", list.len(), began.elapsed(), counts[1], counts[2]);
        }
    }
}
