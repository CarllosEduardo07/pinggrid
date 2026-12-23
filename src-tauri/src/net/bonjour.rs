//! The names people give their devices, as the devices announce them on the
//! network with mDNS service discovery (Bonjour): "iPhone de Carlos",
//! "TV da Sala", "HP LaserJet 404". Phones, TVs, speakers, printers and
//! Macs answer one question sent to the whole network, each straight back
//! to the port that asked (RFC 6762, section 6.7).

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::{Duration, Instant};

use socket2::{Domain, Protocol, Socket, Type};

/// Services asked for, best source of a name first.
const SERVICES: [&str; 16] = [
    "googlecast",
    "companion-link",
    "airplay",
    "raop",
    "androidtvremote2",
    "amzn-wplay",
    "spotify-connect",
    "sonos",
    "hap",
    "ipp",
    "printer",
    "smb",
    "workstation",
    "device-info",
    "http",
    "rfb",
];

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Announced {
    /// The name its owner gave the device.
    pub name: Option<String>,
    /// The model, such as "iPhone14,2" or "Chromecast".
    pub model: Option<String>,
    /// The services it announces, such as "googlecast" or "airplay".
    pub services: Vec<String>,
    /// Position in SERVICES of the service the name came from.
    rank: usize,
}

const PTR: u16 = 12;
const TXT: u16 = 16;
const SRV: u16 = 33;
const A: u16 = 1;

/// One question per service: "_googlecast._tcp.local", PTR.
pub fn request() -> Vec<u8> {
    let mut packet = Vec::with_capacity(512);
    packet.extend_from_slice(&[0, 0, 0, 0]);
    packet.extend_from_slice(&(SERVICES.len() as u16).to_be_bytes());
    packet.extend_from_slice(&[0, 0, 0, 0, 0, 0]);
    for service in SERVICES {
        for label in [format!("_{service}").as_str(), "_tcp", "local"] {
            packet.push(label.len() as u8);
            packet.extend_from_slice(label.as_bytes());
        }
        packet.push(0);
        packet.extend_from_slice(&PTR.to_be_bytes());
        packet.extend_from_slice(&[0, 1]);
    }
    packet
}

/// The labels of a name that may point back into the packet, and where the
/// name ends in place.
fn read_labels(packet: &[u8], mut at: usize) -> Option<(Vec<String>, usize)> {
    let mut labels = Vec::new();
    let mut end = None;
    for _ in 0..64 {
        let length = *packet.get(at)? as usize;
        if length == 0 {
            return Some((labels, end.unwrap_or(at + 1)));
        }
        if length & 0xC0 == 0xC0 {
            end.get_or_insert(at + 2);
            at = (length & 0x3F) << 8 | *packet.get(at + 1)? as usize;
            continue;
        }
        labels.push(String::from_utf8_lossy(packet.get(at + 1..at + 1 + length)?).into_owned());
        at += 1 + length;
    }
    None
}

/// "key=value" texts of a TXT record.
fn read_txt(data: &[u8]) -> HashMap<String, String> {
    let mut pairs = HashMap::new();
    let mut at = 0;
    while let Some(&length) = data.get(at) {
        let Some(entry) = data.get(at + 1..at + 1 + length as usize) else { break };
        let entry = String::from_utf8_lossy(entry);
        if let Some((key, value)) = entry.split_once('=') {
            pairs.entry(key.to_ascii_lowercase()).or_insert_with(|| value.to_string());
        }
        at += 1 + length as usize;
    }
    pairs
}

fn clean(text: &str) -> Option<String> {
    let text = super::clean_text(text, 60);
    (!text.is_empty()).then_some(text)
}

/// The name a service instance stands for.
fn name_from(service: &str, instance: &str, txt: &HashMap<String, String>) -> Option<String> {
    match service {
        // "Chromecast-6f1e..." is an id; the name is in "fn".
        "googlecast" => txt.get("fn").and_then(|n| clean(n)),
        // "AABBCCDDEEFF@Sala".
        "raop" => clean(instance.split_once('@').map_or(instance, |(_, name)| name)),
        // "amzn.dmgr:..." is an id; the name is in "n".
        "amzn-wplay" => txt.get("n").and_then(|n| clean(n)),
        // "computer [aa:bb:cc:dd:ee:ff]".
        "workstation" => clean(instance.split(" [").next().unwrap_or(instance)),
        // The host name, which the list shows already.
        "device-info" => None,
        _ => clean(instance),
    }
}

fn model_from(service: &str, txt: &HashMap<String, String>) -> Option<String> {
    let key = match service {
        "device-info" | "airplay" => "model",
        "googlecast" => "md",
        "raop" => "am",
        "companion-link" => "rpmd",
        "ipp" | "printer" => "ty",
        _ => return None,
    };
    txt.get(key).and_then(|m| clean(m))
}

/// Adds what one answer tells. Records point to the device's address with
/// SRV and A; without them, the answer came from the device itself.
pub fn read_answer(packet: &[u8], from: Ipv4Addr, found: &mut HashMap<Ipv4Addr, Announced>) -> Option<()> {
    let count = |at: usize| Some(u16::from_be_bytes([*packet.get(at)?, *packet.get(at + 1)?]) as usize);
    let (questions, records) = (count(4)?, count(6)? + count(8)? + count(10)?);
    let mut at = 12;
    for _ in 0..questions {
        at = read_labels(packet, at)?.1 + 4;
    }
    let mut instances: Vec<(String, String, String)> = Vec::new();
    let mut targets: HashMap<String, String> = HashMap::new();
    let mut texts: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut addresses: HashMap<String, Ipv4Addr> = HashMap::new();
    for _ in 0..records {
        let (owner, end) = read_labels(packet, at)?;
        let kind = count(end)? as u16;
        let length = count(end + 8)?;
        let data = end + 10;
        let bytes = packet.get(data..data + length)?;
        let owner_key = owner.join(".").to_lowercase();
        match kind {
            PTR if owner.len() >= 3 && owner[0].starts_with('_') && owner.last()? == "local" => {
                let service = owner[0].trim_start_matches('_').to_lowercase();
                if let Some((labels, _)) = read_labels(packet, data) {
                    if let Some(instance) = labels.first() {
                        instances.push((service, instance.clone(), labels.join(".").to_lowercase()));
                    }
                }
            }
            SRV if length > 6 => {
                if let Some((labels, _)) = read_labels(packet, data + 6) {
                    targets.insert(owner_key, labels.join(".").to_lowercase());
                }
            }
            TXT => {
                texts.insert(owner_key, read_txt(bytes));
            }
            A if length == 4 => {
                addresses.insert(owner_key, Ipv4Addr::new(bytes[0], bytes[1], bytes[2], bytes[3]));
            }
            _ => {}
        }
        at = data + length;
    }
    let empty = HashMap::new();
    for (service, instance, full) in instances {
        let Some(rank) = SERVICES.iter().position(|s| *s == service) else { continue };
        let ip = targets.get(&full).and_then(|host| addresses.get(host)).copied().unwrap_or(from);
        let txt = texts.get(&full).unwrap_or(&empty);
        let entry = found.entry(ip).or_insert_with(|| Announced { rank: usize::MAX, ..Announced::default() });
        if !entry.services.contains(&service) {
            entry.services.push(service.clone());
        }
        if let Some(name) = name_from(&service, &instance, txt) {
            if rank < entry.rank {
                entry.name = Some(name);
                entry.rank = rank;
            }
        }
        if entry.model.is_none() {
            entry.model = model_from(&service, txt);
        }
    }
    Some(())
}

/// Asks the network that `local` is on and gathers the answers.
pub fn browse(local: Ipv4Addr, wait_ms: u64, keep_going: &dyn Fn() -> bool) -> HashMap<Ipv4Addr, Announced> {
    let mut found = HashMap::new();
    let Ok(socket) = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP)) else { return found };
    let ready = socket.bind(&SocketAddr::from((local, 0)).into()).is_ok()
        && socket.set_multicast_if_v4(&local).is_ok()
        && socket.set_multicast_ttl_v4(255).is_ok();
    if !ready {
        return found;
    }
    let target = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(224, 0, 0, 251), 5353)).into();
    let question = request();
    let began = Instant::now();
    let mut sent = 0;
    let mut buffer = [std::mem::MaybeUninit::<u8>::uninit(); 9000];
    while began.elapsed() < Duration::from_millis(wait_ms) && keep_going() {
        // Asked three times: UDP may lose one, and sleepy phones wake up.
        if sent < 3 && began.elapsed() >= Duration::from_millis([0, 300, 1000][sent]) {
            let _ = socket.send_to(&question, &target);
            sent += 1;
        }
        let _ = socket.set_read_timeout(Some(Duration::from_millis(150)));
        let Ok((size, from)) = socket.recv_from(&mut buffer) else { continue };
        let Some(SocketAddr::V4(from)) = from.as_socket() else { continue };
        let bytes: Vec<u8> = buffer[..size].iter().map(|b| unsafe { b.assume_init() }).collect();
        let _ = read_answer(&bytes, *from.ip(), &mut found);
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name(labels: &[&str]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for label in labels {
            bytes.push(label.len() as u8);
            bytes.extend_from_slice(label.as_bytes());
        }
        bytes.push(0);
        bytes
    }

    fn record(owner: &[u8], kind: u16, data: &[u8]) -> Vec<u8> {
        let mut bytes = owner.to_vec();
        bytes.extend_from_slice(&kind.to_be_bytes());
        bytes.extend_from_slice(&[0, 1, 0, 0, 0, 120]);
        bytes.extend_from_slice(&(data.len() as u16).to_be_bytes());
        bytes.extend_from_slice(data);
        bytes
    }

    #[test]
    fn asks_for_every_service() {
        let packet = request();
        assert_eq!(u16::from_be_bytes([packet[4], packet[5]]) as usize, SERVICES.len());
        assert_eq!(&packet[12..24], b"\x0b_googlecast");
    }

    #[test]
    fn reads_the_name_of_a_phone_and_of_a_tv() {
        let from = Ipv4Addr::new(192, 168, 0, 5);
        let mut packet = vec![0, 0, 0x84, 0, 0, 0, 0, 2, 0, 0, 0, 0];
        packet.extend(record(&name(&["_companion-link", "_tcp", "local"]), PTR, &name(&["iPhone de Carlos", "_companion-link", "_tcp", "local"])));
        packet.extend(record(&name(&["iPhone de Carlos", "_companion-link", "_tcp", "local"]), TXT, b"\x0frpMd=iPhone14,2\x06rpFl=0"));
        let mut found = HashMap::new();
        read_answer(&packet, from, &mut found).unwrap();
        let phone = &found[&from];
        assert_eq!(phone.name.as_deref(), Some("iPhone de Carlos"));
        assert_eq!(phone.model.as_deref(), Some("iPhone14,2"));
        assert_eq!(phone.services, ["companion-link"]);

        // A Chromecast names itself in TXT, and its address comes in SRV and A.
        let tv = Ipv4Addr::new(192, 168, 0, 9);
        let instance = name(&["Chromecast-6f1e", "_googlecast", "_tcp", "local"]);
        let mut packet = vec![0, 0, 0x84, 0, 0, 0, 0, 4, 0, 0, 0, 0];
        packet.extend(record(&name(&["_googlecast", "_tcp", "local"]), PTR, &instance));
        packet.extend(record(&instance, TXT, b"\x0afn=TV Sala\x0dmd=Chromecast"));
        let mut srv = vec![0, 0, 0, 0, 0x1f, 0x49];
        srv.extend(name(&["6f1e", "local"]));
        packet.extend(record(&instance, SRV, &srv));
        packet.extend(record(&name(&["6f1e", "local"]), A, &tv.octets()));
        read_answer(&packet, from, &mut found).unwrap();
        assert_eq!(found[&tv].name.as_deref(), Some("TV Sala"));
        assert_eq!(found[&tv].model.as_deref(), Some("Chromecast"));
    }

    #[test]
    fn keeps_the_best_name_and_reads_broken_answers_safely() {
        let from = Ipv4Addr::new(10, 0, 0, 2);
        let mut found = HashMap::new();
        for (service, instance) in [("http", "Web page"), ("raop", "A1B2C3D4E5F6@Sala de Estar")] {
            let mut packet = vec![0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0];
            let owner = format!("_{service}");
            packet.extend(record(&name(&[&owner, "_tcp", "local"]), PTR, &name(&[instance, &owner, "_tcp", "local"])));
            read_answer(&packet, from, &mut found).unwrap();
        }
        assert_eq!(found[&from].name.as_deref(), Some("Sala de Estar"));
        assert_eq!(read_answer(&[0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0, 5], from, &mut found), None);
    }
}
