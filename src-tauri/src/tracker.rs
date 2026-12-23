//! Turns a stream of ping lines into failure incidents.

use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

use crate::ping::Kind;

const LINES_BEFORE: usize = 10;
const LINES_FAILING: usize = 10;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Line {
    /// When the request was sent, in Unix milliseconds. Unique per address.
    pub ts: i64,
    pub kind: Kind,
    pub from: Option<String>,
    pub ms: u32,
    pub ttl: Option<u8>,
    /// The HTTP status, for web addresses. Older files have none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    /// Still failing.
    Active,
    /// The host answered again.
    Recovered,
    /// The user stopped the ping, or closed the app, while it was failing.
    Stopped,
    /// The app ended abruptly while it was failing.
    Interrupted,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Incident {
    pub id: String,
    /// The run it belongs to. Files from version 1.0.0 do not have it.
    #[serde(default)]
    pub run: String,
    pub address: String,
    pub name: String,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub lost: u32,
    pub kind: Kind,
    pub state: State,
    /// Replies just before the failure, the first failures, and the recovery.
    pub excerpt: Vec<Line>,
}

pub struct Tracker {
    address: String,
    name: String,
    recent: VecDeque<Line>,
    current: Option<Incident>,
}

impl Tracker {
    pub fn new(address: String, name: String) -> Self {
        Tracker { address, name, recent: VecDeque::new(), current: None }
    }

    /// Feeds one line. Returns the incident it opened, extended or closed.
    pub fn push(&mut self, line: &Line) -> Option<Incident> {
        let changed = if line.kind == Kind::Ok {
            self.current.take().map(|mut incident| {
                incident.state = State::Recovered;
                incident.ended_at = Some(line.ts);
                incident.excerpt.push(line.clone());
                incident
            })
        } else if let Some(incident) = self.current.as_mut() {
            incident.lost += 1;
            if incident.lost as usize <= LINES_FAILING {
                incident.excerpt.push(line.clone());
            }
            Some(incident.clone())
        } else {
            let mut excerpt: Vec<Line> = self.recent.iter().cloned().collect();
            excerpt.push(line.clone());
            self.current = Some(Incident {
                id: format!("{}@{}", self.address, line.ts),
                run: String::new(),
                address: self.address.clone(),
                name: self.name.clone(),
                started_at: line.ts,
                ended_at: None,
                lost: 1,
                kind: line.kind,
                state: State::Active,
                excerpt,
            });
            self.current.clone()
        };
        if self.recent.len() == LINES_BEFORE {
            self.recent.pop_front();
        }
        self.recent.push_back(line.clone());
        changed
    }

    /// Closes the open incident, if any, because the ping is being stopped.
    pub fn stop(&mut self, now: i64) -> Option<Incident> {
        let mut incident = self.current.take()?;
        incident.state = State::Stopped;
        incident.ended_at = Some(now);
        Some(incident)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(ts: i64, kind: Kind) -> Line {
        Line { ts, kind, from: None, ms: 0, ttl: None, status: None }
    }

    fn tracker() -> Tracker {
        Tracker::new("10.0.0.1".into(), "Server".into())
    }

    #[test]
    fn replies_open_nothing() {
        let mut t = tracker();
        assert!((0..50).all(|i| t.push(&line(i, Kind::Ok)).is_none()));
        assert!(t.stop(99).is_none());
    }

    #[test]
    fn consecutive_failures_are_one_incident() {
        let mut t = tracker();
        t.push(&line(1, Kind::Ok));
        let opened = t.push(&line(2, Kind::Timeout)).unwrap();
        assert_eq!((opened.state, opened.lost, opened.started_at), (State::Active, 1, 2));
        let extended = t.push(&line(3, Kind::Host)).unwrap();
        assert_eq!((extended.lost, extended.kind), (2, Kind::Timeout));
        let closed = t.push(&line(4, Kind::Ok)).unwrap();
        assert_eq!(closed.id, opened.id);
        assert_eq!((closed.state, closed.ended_at, closed.lost), (State::Recovered, Some(4), 2));
        assert_eq!(closed.excerpt.iter().map(|l| l.ts).collect::<Vec<_>>(), [1, 2, 3, 4]);
        assert!(t.push(&line(5, Kind::Ok)).is_none());
    }

    #[test]
    fn excerpt_stays_bounded() {
        let mut t = tracker();
        for i in 0..100 {
            t.push(&line(i, Kind::Ok));
        }
        for i in 100..5000 {
            t.push(&line(i, Kind::Timeout));
        }
        let closed = t.push(&line(5000, Kind::Ok)).unwrap();
        assert_eq!(closed.lost, 4900);
        assert_eq!(closed.excerpt.len(), LINES_BEFORE + LINES_FAILING + 1);
        assert_eq!(closed.excerpt[0].ts, 90);
    }

    #[test]
    fn stopping_closes_the_open_incident() {
        let mut t = tracker();
        t.push(&line(1, Kind::Dns));
        let stopped = t.stop(7).unwrap();
        assert_eq!((stopped.state, stopped.ended_at), (State::Stopped, Some(7)));
        assert!(t.stop(8).is_none());
    }
}
