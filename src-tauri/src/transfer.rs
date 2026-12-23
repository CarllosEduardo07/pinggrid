//! The file that carries chosen parts of the app to another computer.

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::book::Record;
use crate::storage::{Settings, Target};
use crate::tracker::Incident;

const APP: &str = "PingGrid";
const VERSION: u32 = 1;

/// Every part is optional: the user picks what goes in.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Bundle {
    app: String,
    version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub targets: Option<Vec<Target>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<Settings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub records: Option<Vec<Record>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incidents: Option<Vec<Incident>>,
}

/// Which parts to export or import.
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Parts {
    pub targets: bool,
    pub open: bool,
    pub settings: bool,
    pub records: bool,
    pub incidents: bool,
}

/// What a file holds, so the user can choose before anything changes.
#[derive(Debug, PartialEq, Serialize)]
pub struct Contents {
    targets: Option<usize>,
    open: Option<usize>,
    settings: Option<usize>,
    records: Option<usize>,
    incidents: Option<usize>,
}

impl Bundle {
    pub fn new() -> Self {
        Bundle { app: APP.into(), version: VERSION, ..Default::default() }
    }

    pub fn contents(&self) -> Contents {
        Contents {
            targets: self.targets.as_ref().map(Vec::len),
            open: self.open.as_ref().map(Vec::len),
            settings: self.settings.as_ref().map(|_| 1),
            records: self.records.as_ref().map(Vec::len),
            incidents: self.incidents.as_ref().map(Vec::len),
        }
    }

    pub fn write(&self, path: &Path) -> Result<(), String> {
        let text = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        fs::write(path, text).map_err(|e| e.to_string())
    }

    /// Errors are the codes the interface translates, or the system's message.
    pub fn read(path: &Path) -> Result<Self, String> {
        let bytes = fs::read(path).map_err(|e| e.to_string())?;
        let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| "notPingGrid")?;
        if value["app"] != APP {
            return Err("notPingGrid".into());
        }
        if value["version"].as_u64().is_none_or(|v| v > u64::from(VERSION)) {
            return Err("newerFile".into());
        }
        serde_json::from_value(value).map_err(|_| "damagedFile".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::test_folder;

    #[test]
    fn carries_only_the_chosen_parts() {
        let path = test_folder("bundle").join("export.json");
        let target = Target { id: "a".into(), name: "Recepção".into(), address: "10.0.0.9".into(), group: String::new() };
        let bundle = Bundle { targets: Some(vec![target.clone()]), ..Bundle::new() };
        bundle.write(&path).unwrap();
        let read = Bundle::read(&path).unwrap();
        assert_eq!(read.targets, Some(vec![target]));
        assert_eq!(
            read.contents(),
            Contents { targets: Some(1), open: None, settings: None, records: None, incidents: None }
        );
    }

    #[test]
    fn refuses_files_it_cannot_use() {
        let path = test_folder("refuses").join("x.json");
        let cases = [
            ("not json", "notPingGrid"),
            (r#"{"targets":[]}"#, "notPingGrid"),
            (r#"{"app":"PingGrid","version":99}"#, "newerFile"),
            (r#"{"app":"PingGrid","version":1,"targets":[{"id":1}]}"#, "damagedFile"),
        ];
        for (text, error) in cases {
            fs::write(&path, text).unwrap();
            assert_eq!(Bundle::read(&path).unwrap_err(), error, "{text}");
        }
    }
}
