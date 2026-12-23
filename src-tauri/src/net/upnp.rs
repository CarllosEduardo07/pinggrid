//! UPnP: routers, TVs, media boxes, printers and NAS announce a name, maker
//! and model. One SSDP question to the network, then each device's
//! description file.

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::{Duration, Instant};

use serde::Serialize;
use socket2::{Domain, Protocol, Socket, Type};

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Upnp {
    pub name: Option<String>,
    pub maker: Option<String>,
    pub model: Option<String>,
    /// The last part of the device type, such as "InternetGatewayDevice",
    /// "MediaRenderer" or "Printer".
    pub kind: Option<String>,
    pub server: Option<String>,
}

const SEARCH: &str = "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: upnp:rootdevice\r\n\r\n";

/// A header of an SSDP answer, by name, ignoring case.
fn header<'a>(answer: &'a str, name: &str) -> Option<&'a str> {
    answer.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.trim().eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

/// Who answered, with where their description is and their server line.
pub fn search(local: Ipv4Addr, wait_ms: u64, keep_going: &dyn Fn() -> bool) -> HashMap<Ipv4Addr, (String, Option<String>)> {
    let mut found = HashMap::new();
    let Ok(socket) = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP)) else { return found };
    let bound = socket.bind(&SocketAddr::from((local, 0)).into()).is_ok()
        && socket.set_multicast_if_v4(&local).is_ok()
        && socket.set_multicast_ttl_v4(2).is_ok();
    if !bound {
        return found;
    }
    let target = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(239, 255, 255, 250), 1900)).into();
    let began = Instant::now();
    let mut sent = 0;
    let mut buffer = [std::mem::MaybeUninit::<u8>::uninit(); 2048];
    while began.elapsed() < Duration::from_millis(wait_ms) && keep_going() {
        // Asked three times: UDP may lose one.
        if sent < 3 && began.elapsed() >= Duration::from_millis(400 * sent) {
            let _ = socket.send_to(SEARCH.as_bytes(), &target);
            sent += 1;
        }
        let _ = socket.set_read_timeout(Some(Duration::from_millis(150)));
        let Ok((size, from)) = socket.recv_from(&mut buffer) else { continue };
        let Some(SocketAddr::V4(from)) = from.as_socket() else { continue };
        let bytes: Vec<u8> = buffer[..size].iter().map(|b| unsafe { b.assume_init() }).collect();
        let answer = String::from_utf8_lossy(&bytes);
        if let Some(location) = header(&answer, "location") {
            found
                .entry(*from.ip())
                .or_insert_with(|| (location.to_string(), header(&answer, "server").map(|s| super::clean_text(s, 80))));
        }
    }
    found
}

/// The text inside the first <name>…</name>, outside any nested device
/// list being fine since the root device comes first.
fn tag(xml: &str, name: &str) -> Option<String> {
    let open = format!("<{name}>");
    let start = xml.find(&open)? + open.len();
    let end = start + xml[start..].find(&format!("</{name}>"))?;
    let text = super::clean_text(&crate::web::unescape(&xml[start..end]), 80);
    (!text.is_empty()).then_some(text)
}

pub fn parse_description(xml: &str) -> Upnp {
    Upnp {
        name: tag(xml, "friendlyName"),
        maker: tag(xml, "manufacturer"),
        model: match (tag(xml, "modelName"), tag(xml, "modelNumber")) {
            (Some(name), Some(number)) if !name.contains(&number) => Some(format!("{name} {number}")),
            (name, number) => name.or(number),
        },
        kind: tag(xml, "deviceType").and_then(|t| t.split(':').nth(3).map(str::to_string)),
        server: None,
    }
}

/// Reads a device's description. Only from the device itself, so an answer
/// cannot send the app to some other address.
pub fn describe(ip: Ipv4Addr, location: &str, server: Option<String>) -> Option<Upnp> {
    let host = location.strip_prefix("http://")?.split(['/', ':']).next()?;
    if host.parse::<Ipv4Addr>().ok()? != ip {
        return None;
    }
    let page = crate::web::page(location, 2500, 64 * 1024)?;
    let mut upnp = parse_description(&page.body);
    upnp.server = server;
    Some(upnp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_device_description() {
        let xml = r#"<?xml version="1.0"?><root><device>
            <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
            <friendlyName>[TV] Sala &amp; Cozinha</friendlyName>
            <manufacturer>Samsung Electronics</manufacturer>
            <modelName>UN55TU8000</modelName><modelNumber>AllShare1.0</modelNumber>
            <deviceList><device><friendlyName>inner</friendlyName></device></deviceList>
        </device></root>"#;
        let upnp = parse_description(xml);
        assert_eq!(upnp.name.as_deref(), Some("[TV] Sala & Cozinha"));
        assert_eq!(upnp.maker.as_deref(), Some("Samsung Electronics"));
        assert_eq!(upnp.model.as_deref(), Some("UN55TU8000 AllShare1.0"));
        assert_eq!(upnp.kind.as_deref(), Some("MediaRenderer"));
    }

    #[test]
    fn reads_ssdp_headers_in_any_case() {
        let answer = "HTTP/1.1 200 OK\r\nLOCATION: http://192.168.0.1:1900/igd.xml\r\nServer: Linux UPnP/1.0\r\n\r\n";
        assert_eq!(header(answer, "location"), Some("http://192.168.0.1:1900/igd.xml"));
        assert_eq!(header(answer, "SERVER"), Some("Linux UPnP/1.0"));
        assert_eq!(header(answer, "st"), None);
    }

    #[test]
    fn ignores_descriptions_on_other_addresses() {
        let ip = Ipv4Addr::new(192, 168, 0, 1);
        assert_eq!(describe(ip, "http://10.0.0.5/desc.xml", None), None);
        assert_eq!(describe(ip, "file:///c:/x.xml", None), None);
    }
}
