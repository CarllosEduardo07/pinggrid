//! The history: failures, plus one record per address and day.
//!
//! A run goes from opening (or clearing) a pane to clearing or closing it.
//! Pausing does not end a run. A run that crosses midnight gets one record per
//! day, so each record belongs to a single date.

use std::collections::HashMap;
use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::ping::Kind;
use crate::storage::{Entry, Log};
use crate::tracker::{Incident, Line, State};

const SAVE_EVERY_MS: i64 = 60_000;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub id: String,
    pub run: String,
    pub address: String,
    pub name: String,
    /// Local date, as `YYYY-MM-DD`.
    pub day: String,
    pub started_at: i64,
    pub ended_at: i64,
    /// Time spent pinging. Pauses do not count.
    pub active_ms: i64,
    /// Part of `active_ms` without a reply.
    pub down_ms: i64,
    pub sent: u32,
    pub lost: u32,
    pub failures: u32,
    pub rtt_sum: u64,
    pub rtt_min: Option<u32>,
    pub rtt_max: Option<u32>,
}

impl Entry for Record {
    const MAX: usize = 20_000;

    fn id(&self) -> &str {
        &self.id
    }

    fn started_at(&self) -> i64 {
        self.started_at
    }
}

impl Entry for Incident {
    const MAX: usize = 5_000;

    fn id(&self) -> &str {
        &self.id
    }

    fn started_at(&self) -> i64 {
        self.started_at
    }

    fn restore(&mut self) {
        if self.state == State::Active {
            self.state = State::Interrupted;
        }
    }
}

struct Live {
    run: String,
    name: String,
    keep: bool,
    record: Option<Record>,
    /// Time and outcome of the latest line, or `None` while paused.
    last: Option<(i64, bool)>,
    saved_at: i64,
}

impl Live {
    fn new(address: &str, name: String, keep: bool, now: i64) -> Self {
        let run = format!("{address}@{now}");
        Live { run, name, keep, record: None, last: None, saved_at: now }
    }

    /// Counts the time since the latest line. A longer gap than `max_gap`
    /// means the computer was asleep, not pinging.
    fn advance(&mut self, now: i64, max_gap: i64) {
        if let (Some(record), Some((ts, ok))) = (self.record.as_mut(), self.last) {
            let gap = (now - ts).clamp(0, max_gap);
            record.active_ms += gap;
            if !ok {
                record.down_ms += gap;
            }
            record.ended_at = record.ended_at.max(ts + gap);
        }
    }
}

pub struct Book {
    pub incidents: Log<Incident>,
    pub records: Log<Record>,
    live: HashMap<String, Live>,
}

impl Book {
    pub fn load(folder: &Path) -> Self {
        Book {
            incidents: Log::load(folder.join("history.jsonl")),
            records: Log::load(folder.join("records.jsonl")),
            live: HashMap::new(),
        }
    }

    /// Begins a run, unless the address already has one (it was paused).
    pub fn open(&mut self, address: &str, name: String, now: i64) {
        self.live
            .entry(address.to_owned())
            .or_insert_with(|| Live::new(address, name, true, now));
    }

    pub fn set_keep(&mut self, address: &str, keep: bool) {
        if let Some(live) = self.live.get_mut(address) {
            live.keep = keep;
        }
    }

    pub fn line(&mut self, address: &str, line: &Line, day: &str, max_gap: i64) -> io::Result<()> {
        let Some(live) = self.live.get_mut(address) else { return Ok(()) };
        live.advance(line.ts, max_gap);
        if let Some(finished) = live.record.take_if(|r| r.day != day) {
            self.records.put(finished, true)?;
        }
        let record = live.record.get_or_insert_with(|| Record {
            id: format!("{}/{day}", live.run),
            run: live.run.clone(),
            address: address.to_owned(),
            name: live.name.clone(),
            day: day.to_owned(),
            started_at: line.ts,
            ended_at: line.ts,
            active_ms: 0,
            down_ms: 0,
            sent: 0,
            lost: 0,
            failures: 0,
            rtt_sum: 0,
            rtt_min: None,
            rtt_max: None,
        });
        let ok = line.kind == Kind::Ok;
        if ok {
            record.rtt_sum += u64::from(line.ms);
            record.rtt_min = Some(record.rtt_min.map_or(line.ms, |ms| ms.min(line.ms)));
            record.rtt_max = Some(record.rtt_max.map_or(line.ms, |ms| ms.max(line.ms)));
        } else {
            record.lost += 1;
            // A failure still going at midnight counts on both days.
            if record.sent == 0 || live.last.is_none_or(|(_, ok)| ok) {
                record.failures += 1;
            }
        }
        record.sent += 1;
        record.ended_at = line.ts;
        live.last = Some((line.ts, ok));

        let save = line.ts - live.saved_at >= SAVE_EVERY_MS;
        if save {
            live.saved_at = line.ts;
        }
        self.records.put(record.clone(), save)
    }

    /// Ties the failure to its run and stores it. Only the lost count changes
    /// between opening and closing, so those updates stay in memory.
    pub fn incident(&mut self, incident: &mut Incident) -> io::Result<()> {
        if let Some(live) = self.live.get(&incident.address) {
            incident.run = live.run.clone();
        }
        let save = incident.lost == 1 || incident.state != State::Active;
        self.incidents.put(incident.clone(), save)
    }

    pub fn pause(&mut self, address: &str, now: i64, max_gap: i64) -> io::Result<()> {
        let Some(live) = self.live.get_mut(address) else { return Ok(()) };
        live.advance(now, max_gap);
        live.last = None;
        match &live.record {
            Some(record) => self.records.put(record.clone(), true),
            None => Ok(()),
        }
    }

    /// Ends a run. Unless it is to be kept, everything it stored is removed.
    pub fn close(&mut self, address: &str, now: i64, max_gap: i64) -> io::Result<()> {
        self.pause(address, now, max_gap)?;
        let Some(live) = self.live.remove(address) else { return Ok(()) };
        if live.keep {
            return Ok(());
        }
        self.records.retain(|r| r.run != live.run)?;
        self.incidents.retain(|i| i.run != live.run)
    }

    /// Ends a run and begins another with the same name and choice to keep.
    pub fn restart(&mut self, address: &str, now: i64, max_gap: i64) -> io::Result<String> {
        let Some(old) = self.live.get(address) else { return Ok(String::new()) };
        let next = Live::new(address, old.name.clone(), old.keep, now);
        let name = next.name.clone();
        let closed = self.close(address, now, max_gap);
        self.live.insert(address.to_owned(), next);
        closed.map(|()| name)
    }

    pub fn close_all(&mut self, now: i64, max_gap: i64) {
        let addresses: Vec<String> = self.live.keys().cloned().collect();
        for address in addresses {
            let _ = self.close(&address, now, max_gap);
        }
    }

    /// Forgets everything except the runs that are still open.
    pub fn clear(&mut self) -> io::Result<()> {
        let live = &self.live;
        self.records.retain(|r| live.get(&r.address).is_some_and(|l| l.run == r.run))?;
        self.incidents.retain(|i| i.state == State::Active)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::test_folder;

    const IP: &str = "10.0.0.1";
    const GAP: i64 = 60_000;

    fn line(ts: i64, reply: Option<u32>) -> Line {
        let kind = if reply.is_some() { Kind::Ok } else { Kind::Timeout };
        Line { ts, kind, from: None, ms: reply.unwrap_or(0), ttl: None, status: None }
    }

    fn incident(ts: i64) -> Incident {
        Incident {
            id: format!("{IP}@{ts}"),
            run: String::new(),
            address: IP.into(),
            name: String::new(),
            started_at: ts,
            ended_at: None,
            lost: 1,
            kind: Kind::Timeout,
            state: State::Active,
            excerpt: vec![],
        }
    }

    #[test]
    fn a_run_adds_up() {
        let folder = test_folder("adds-up");
        let mut book = Book::load(&folder);
        book.open(IP, "Server".into(), 0);
        for (ts, reply) in
            [(0, Some(10)), (1000, None), (2000, None), (3000, Some(40)), (4000, None), (5000, Some(1))]
        {
            book.line(IP, &line(ts, reply), "2026-01-01", GAP).unwrap();
        }
        book.pause(IP, 6000, GAP).unwrap();
        // Ten seconds paused, then one more second.
        book.open(IP, "Server".into(), 16_000);
        book.line(IP, &line(16_000, Some(5)), "2026-01-01", GAP).unwrap();
        book.close(IP, 17_000, GAP).unwrap();

        let again = Book::load(&folder);
        let [r] = again.records.items() else { panic!("expected one record") };
        assert_eq!((r.sent, r.lost, r.failures), (7, 3, 2));
        assert_eq!((r.active_ms, r.down_ms), (7000, 3000));
        assert_eq!((r.rtt_min, r.rtt_max, r.rtt_sum), (Some(1), Some(40), 56));
        assert_eq!((r.started_at, r.ended_at, r.name.as_str()), (0, 17_000, "Server"));
    }

    #[test]
    fn midnight_splits_a_run_and_sleep_does_not_count() {
        let mut book = Book::load(&test_folder("midnight"));
        book.open(IP, String::new(), 0);
        book.line(IP, &line(0, None), "2026-01-01", GAP).unwrap();
        book.line(IP, &line(1000, None), "2026-01-02", GAP).unwrap();
        book.line(IP, &line(9_000_000, Some(3)), "2026-01-02", GAP).unwrap();
        let seen: Vec<_> = book
            .records
            .items()
            .iter()
            .map(|r| (r.day.as_str(), r.sent, r.failures, r.active_ms))
            .collect();
        assert_eq!(seen, [("2026-01-01", 1, 1, 1000), ("2026-01-02", 2, 1, GAP)]);
    }

    #[test]
    fn a_run_not_kept_leaves_nothing_behind() {
        let folder = test_folder("not-kept");
        let mut book = Book::load(&folder);
        book.open(IP, String::new(), 0);
        book.line(IP, &line(0, None), "2026-01-01", GAP).unwrap();
        book.incident(&mut incident(0)).unwrap();
        // Kept: clearing stores it.
        book.restart(IP, 1000, GAP).unwrap();
        book.set_keep(IP, false);
        book.line(IP, &line(2000, None), "2026-01-01", GAP).unwrap();
        book.incident(&mut incident(2000)).unwrap();
        // The choice survives a clear.
        book.restart(IP, 3000, GAP).unwrap();
        book.line(IP, &line(4000, None), "2026-01-01", GAP).unwrap();
        book.close(IP, 5000, GAP).unwrap();

        let again = Book::load(&folder);
        assert_eq!(again.records.items().iter().map(|r| r.started_at).collect::<Vec<_>>(), [0]);
        assert_eq!(again.incidents.items().iter().map(|i| i.started_at).collect::<Vec<_>>(), [0]);
    }

    #[test]
    fn clearing_the_history_spares_open_runs() {
        let mut book = Book::load(&test_folder("clear"));
        book.open(IP, String::new(), 0);
        book.line(IP, &line(0, Some(1)), "2026-01-01", GAP).unwrap();
        book.restart(IP, 1000, GAP).unwrap();
        book.line(IP, &line(2000, Some(1)), "2026-01-01", GAP).unwrap();
        assert_eq!(book.records.items().len(), 2);
        book.clear().unwrap();
        assert_eq!(book.records.items().iter().map(|r| r.started_at).collect::<Vec<_>>(), [2000]);
    }
}
