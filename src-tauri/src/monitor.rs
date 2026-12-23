//! Runs one ping loop per address, each on its own thread.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::ping::{self, Kind, Reply};
use crate::web;
use crate::tracker::{Incident, Line, Tracker};

/// After this many failures in a row, look the host name up again.
const RESOLVE_EVERY: u32 = 10;
/// Pings between looks at which address of this computer they leave from.
const LOCAL_EVERY: u32 = 15;

pub enum Event {
    Resolved { address: String, ip: String },
    /// The address of this computer the pings leave from.
    Local { address: String, ip: String },
    Line { address: String, line: Line },
    Incident(Incident),
}

pub type Sink = Arc<dyn Fn(Event) + Send + Sync>;

pub struct Timing {
    pub interval_ms: AtomicU64,
    pub timeout_ms: AtomicU32,
}

impl Timing {
    pub fn new(interval_ms: u64, timeout_ms: u32) -> Self {
        Timing {
            interval_ms: AtomicU64::new(interval_ms),
            timeout_ms: AtomicU32::new(timeout_ms),
        }
    }
}

struct Run {
    address: String,
    /// `None` once the run has been stopped.
    tracker: Mutex<Option<Tracker>>,
    wake: Condvar,
}

pub struct Monitors {
    runs: Mutex<HashMap<String, Arc<Run>>>,
    pub timing: Arc<Timing>,
    sink: Sink,
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

impl Monitors {
    pub fn new(sink: Sink, timing: Arc<Timing>) -> Self {
        Monitors { runs: Mutex::default(), timing, sink }
    }

    /// Starts pinging an address. Does nothing if it is already running.
    pub fn start(&self, address: String, name: String) -> std::io::Result<()> {
        let mut runs = self.runs.lock().unwrap();
        if runs.contains_key(&address) {
            return Ok(());
        }
        let run = Arc::new(Run {
            address: address.clone(),
            tracker: Mutex::new(Some(Tracker::new(address.clone(), name))),
            wake: Condvar::new(),
        });
        let (worker, timing, sink) = (run.clone(), self.timing.clone(), self.sink.clone());
        thread::Builder::new()
            .name(format!("ping {address}"))
            .spawn(move || ping_loop(&worker, &timing, &sink))?;
        runs.insert(address, run);
        Ok(())
    }

    /// Stops an address at once: nothing is reported for it afterwards, even
    /// if its thread is still waiting for a reply. Returns whether it was running.
    pub fn stop(&self, address: &str) -> bool {
        let Some(run) = self.runs.lock().unwrap().remove(address) else { return false };
        let mut tracker = run.tracker.lock().unwrap();
        if let Some(incident) = tracker.take().and_then(|mut t| t.stop(now_ms())) {
            (self.sink)(Event::Incident(incident));
        }
        run.wake.notify_all();
        true
    }

    pub fn is_running(&self, address: &str) -> bool {
        self.runs.lock().unwrap().contains_key(address)
    }

    pub fn any_running(&self) -> bool {
        !self.runs.lock().unwrap().is_empty()
    }

    pub fn stop_all(&self) {
        let addresses: Vec<String> = self.runs.lock().unwrap().keys().cloned().collect();
        for address in addresses {
            self.stop(&address);
        }
    }
}

fn ping_loop(run: &Run, timing: &Timing, sink: &Sink) {
    let mut target = None;
    let mut failures = 0u32;
    let mut last_ts = 0;
    let mut count = 0u32;
    let mut local = None;
    let (base, source) = ping::split_source(&run.address);
    loop {
        let began = Instant::now();
        // Line times identify a line, so they must never repeat.
        let ts = now_ms().max(last_ts + 1);
        last_ts = ts;

        let web = ping::is_web(base);
        let host = ping::host_of(base);
        let port = if web { None } else { ping::split_port(base).1 };
        let mut resolved = None;
        if target.is_none() || (failures > 0 && failures % RESOLVE_EVERY == 0) {
            let found = ping::resolve_for(host, source);
            if found.is_some() && found != target {
                target = found;
                resolved = found;
            }
        }
        let timeout = timing.timeout_ms.load(Ordering::Relaxed);
        let reply = match (target, port) {
            // WinHTTP looks the name up itself, through the proxy if there is one.
            _ if web => Reply { from: target, ..web::check(base, timeout) },
            (Some(ip), Some(port)) => ping::connect_from(ip, port, source, timeout),
            (Some(ip), None) => ping::echo_from(ip, source, timeout),
            (None, _) => Reply::failed(Kind::Dns),
        };
        failures = if reply.kind == Kind::Ok { 0 } else { failures.wrapping_add(1) };
        let mut moved = None;
        if resolved.is_some() || count % LOCAL_EVERY == 0 {
            let now = target.and_then(|ip| ping::local_for(ip, source));
            if now.is_some() && now != local {
                local = now;
                moved = now;
            }
        }
        count = count.wrapping_add(1);
        let line = Line {
            ts,
            kind: reply.kind,
            from: reply.from.map(|ip| ip.to_string()),
            ms: reply.ms,
            ttl: reply.ttl,
            status: reply.status,
        };

        let mut guard = run.tracker.lock().unwrap();
        let Some(tracker) = guard.as_mut() else { return };
        if let Some(ip) = resolved {
            sink(Event::Resolved { address: run.address.clone(), ip: ip.to_string() });
        }
        if let Some(ip) = moved {
            sink(Event::Local { address: run.address.clone(), ip: ip.to_string() });
        }
        let incident = tracker.push(&line);
        sink(Event::Line { address: run.address.clone(), line });
        if let Some(incident) = incident {
            sink(Event::Incident(incident));
        }

        let interval = Duration::from_millis(timing.interval_ms.load(Ordering::Relaxed));
        let rest = interval.saturating_sub(began.elapsed());
        let (guard, _) = run.wake.wait_timeout_while(guard, rest, |t| t.is_some()).unwrap();
        if guard.is_none() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracker::State;

    fn recorder() -> (Sink, Arc<Mutex<Vec<Event>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let copy = events.clone();
        (Arc::new(move |e| copy.lock().unwrap().push(e)), events)
    }

    #[test]
    fn pings_several_addresses_at_once_and_stops_for_good() {
        let (sink, events) = recorder();
        let monitors = Monitors::new(sink, Arc::new(Timing::new(50, 300)));
        for address in ["127.0.0.1", "127.0.0.2", "127.0.0.3"] {
            monitors.start(address.into(), String::new()).unwrap();
            monitors.start(address.into(), String::new()).unwrap();
        }
        thread::sleep(Duration::from_millis(600));
        monitors.stop_all();
        let count = events.lock().unwrap().len();
        for address in ["127.0.0.1", "127.0.0.2", "127.0.0.3"] {
            let replies = events
                .lock()
                .unwrap()
                .iter()
                .filter(|e| {
                    matches!(e, Event::Line { address: a, line }
                        if a == address && line.kind == Kind::Ok)
                })
                .count();
            assert!((4..=13).contains(&replies), "{address}: {replies} replies");
        }
        thread::sleep(Duration::from_millis(200));
        assert_eq!(events.lock().unwrap().len(), count);
    }

    #[test]
    fn stopping_a_failing_address_closes_its_incident() {
        let (sink, events) = recorder();
        let monitors = Monitors::new(sink, Arc::new(Timing::new(50, 100)));
        monitors.start("does-not-exist.invalid".into(), "Gone".into()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        while events.lock().unwrap().is_empty() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        thread::sleep(Duration::from_millis(100));
        monitors.stop("does-not-exist.invalid");
        let events = events.lock().unwrap();
        let Some(Event::Incident(last)) = events.last() else { panic!("no incident") };
        assert_eq!(
            (last.state, last.kind, last.name.as_str()),
            (State::Stopped, Kind::Dns, "Gone")
        );
    }
}
