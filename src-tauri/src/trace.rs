//! Finds the routers on the way to a host, as tracert does, without a console.

use serde::Serialize;

use crate::ping::{self, Kind};

pub const MAX_HOPS: u8 = 30;
const PROBES: usize = 3;
const PROBE_TIMEOUT_MS: u32 = 1000;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hop {
    pub hop: u8,
    /// The router that answered, or `None` if none did.
    pub from: Option<String>,
    /// One time per probe. `None` is a probe without an answer.
    pub times: Vec<Option<u32>>,
    pub reached: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct End {
    pub reached: bool,
    pub hops: u8,
    /// Set when the trace could not start or a router refused to go on.
    pub kind: Option<Kind>,
    pub cancelled: bool,
}

/// Walks the route to `address`, reporting each hop as it is found. Stops
/// early when `keep_going` turns false.
pub fn run(address: &str, keep_going: impl Fn() -> bool, mut on_hop: impl FnMut(&Hop)) -> End {
    let source = ping::split_source(address).1;
    let Some(ip) = ping::resolve_for(ping::host_of(address), source) else {
        return End { reached: false, hops: 0, kind: Some(Kind::Dns), cancelled: false };
    };
    for ttl in 1..=MAX_HOPS {
        let mut hop = Hop { hop: ttl, from: None, times: Vec::with_capacity(PROBES), reached: false };
        let mut refused = None;
        for _ in 0..PROBES {
            if !keep_going() {
                return End { reached: false, hops: ttl - 1, kind: None, cancelled: true };
            }
            let reply = ping::probe(ip, source, ttl, PROBE_TIMEOUT_MS);
            let answered = matches!(reply.kind, Kind::Ok | Kind::Ttl);
            if hop.from.is_none() {
                hop.from = reply.from.map(|ip| ip.to_string());
            }
            hop.times.push(answered.then_some(reply.ms));
            hop.reached |= reply.kind == Kind::Ok;
            if matches!(reply.kind, Kind::Host | Kind::Net) && reply.from.is_some() {
                refused = Some(reply.kind);
            }
        }
        on_hop(&hop);
        if hop.reached || refused.is_some() {
            return End { reached: hop.reached, hops: ttl, kind: refused, cancelled: false };
        }
    }
    End { reached: false, hops: MAX_HOPS, kind: Some(Kind::Timeout), cancelled: false }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reaches_the_local_host_at_once() {
        let mut hops = Vec::new();
        let end = run("127.0.0.1:80", || true, |hop| hops.push(hop.clone()));
        assert!(end.reached);
        assert_eq!(end.hops, 1);
        assert_eq!(hops.len(), 1);
        assert_eq!(hops[0].from.as_deref(), Some("127.0.0.1"));
        assert!(hops[0].times.iter().all(Option::is_some));
    }

    #[test]
    fn stops_when_asked_and_on_unknown_hosts() {
        assert!(run("127.0.0.1", || false, |_| {}).cancelled);
        assert_eq!(run("does-not-exist.invalid", || true, |_| {}).kind, Some(Kind::Dns));
    }
}
