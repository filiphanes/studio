//! What was deleted from the file storage, so that a copy on an agent that was away does not bring it back
//! (docs/MESH.md "Files"). One entry per path, `<ns>/<path>`: when it was deleted (show time, ms) and the time of the
//! version that went. Every version up to that one stays deleted, and a newer file of that name is a file like any other.
//! A file that came back as it was (restored, renamed back, copied in again by hand) gets a newer entry that covers no
//! version.
//!
//! The agents exchange their entries when they copy folders from each other (files.rs `pull_folder`): the newer entry of
//! a path wins, so each deletion reaches every agent once. Kept in `data/files-deleted.json` for `KEEP_MS`, as
//! `{ show, paths: { "<path>": [at, mtime] } }`. The log is one show's (its namespace): what a laptop deleted in another
//! show is not deleted in the one it joins.
use crate::warn;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

/// How long an agent may be away and still learn what was deleted meanwhile.
const KEEP_MS: u64 = 90 * 24 * 3600 * 1000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Entry {
    pub at: u64,
    /// The deleted version's time; 0: the file is back.
    pub mtime: u64,
}

#[derive(Default)]
pub struct Log {
    map: BTreeMap<String, Entry>,
    changed: bool,
}

impl Log {
    pub fn get(&self, path: &str) -> Option<Entry> {
        self.map.get(path).copied()
    }

    /// Whether the version of `path` with this time was deleted.
    pub fn covers(&self, path: &str, mtime: u64) -> bool {
        self.get(path).is_some_and(|e| e.mtime > 0 && mtime <= e.mtime)
    }

    /// Takes an entry unless the log has a newer one of that path.
    pub fn add(&mut self, path: &str, entry: Entry) {
        if self.get(path).is_none_or(|e| entry.at > e.at) {
            self.map.insert(path.to_string(), entry);
            self.changed = true;
        }
    }

    /// `path` is a file again: what the log says of it no longer holds.
    pub fn back(&mut self, path: &str, at: u64) {
        if let Some(e) = self.get(path).filter(|e| e.mtime > 0) {
            self.add(path, Entry { at: at.max(e.at + 1), mtime: 0 });
        }
    }

    /// The entries of `folder` and below.
    pub fn under(&self, folder: &str) -> Vec<(String, Entry)> {
        let prefix = format!("{folder}/");
        self.map.range(prefix.clone()..).take_while(|(p, _)| p.starts_with(&prefix)).map(|(p, e)| (p.clone(), *e)).collect()
    }
}

#[derive(Default, Deserialize, Serialize)]
struct Saved {
    show: Option<String>,
    paths: BTreeMap<String, (u64, u64)>,
}

pub struct Gone {
    file: PathBuf,
    show: Option<String>,
    log: Mutex<Log>,
}

impl Gone {
    pub fn open(file: PathBuf, show: Option<String>) -> Gone {
        let saved = match std::fs::read(&file).map(|raw| serde_json::from_slice::<Saved>(&raw)) {
            Ok(Ok(saved)) if saved.show == show => saved,
            Ok(Err(e)) => {
                warn!("{}: {e}; starting without it", file.display());
                Saved::default()
            }
            _ => Saved::default(),
        };
        let map = saved.paths.into_iter().map(|(path, (at, mtime))| (path, Entry { at, mtime })).collect();
        Gone { file, show, log: Mutex::new(Log { map, changed: false }) }
    }

    /// Runs `f` on the log, and saves the log when `f` changed it. What moves a file and says so here does both in one
    /// `f`, so nothing sees the one without the other.
    pub fn with<T>(&self, f: impl FnOnce(&mut Log) -> T) -> T {
        let mut log = self.log.lock().unwrap();
        let out = f(&mut log);
        if std::mem::take(&mut log.changed) {
            let newest = log.map.values().map(|e| e.at).max().unwrap_or(0);
            log.map.retain(|_, e| newest.saturating_sub(e.at) < KEEP_MS);
            let saved = Saved { show: self.show.clone(), paths: log.map.iter().map(|(p, e)| (p.clone(), (e.at, e.mtime))).collect() };
            if let Err(e) = serde_json::to_vec(&saved).map_err(Into::into).and_then(|bytes| crate::persist::write_atomic(&self.file, &bytes)) {
                warn!("{}: {e}", self.file.display());
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_deletion_covers_the_versions_up_to_it_until_the_file_is_back() {
        let file = std::env::temp_dir().join(format!("studio-gone-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&file);
        let open = |show: &str| Gone::open(file.clone(), Some(show.to_string()));
        let gone = open("church");
        gone.with(|log| {
            log.back("lyrics/songs/a.txt", 5);
            assert_eq!(log.get("lyrics/songs/a.txt"), None, "nothing to take back");
            log.add("lyrics/songs/a.txt", Entry { at: 100, mtime: 50 });
            log.add("lyrics/songs-old/b.txt", Entry { at: 100, mtime: 50 });
            assert!(log.covers("lyrics/songs/a.txt", 50) && log.covers("lyrics/songs/a.txt", 40) && !log.covers("lyrics/songs/a.txt", 51));
            log.add("lyrics/songs/a.txt", Entry { at: 90, mtime: 80 });
            assert!(!log.covers("lyrics/songs/a.txt", 60), "an older entry changes nothing");
        });
        // Another run reads it back, but not in another show.
        assert!(open("concert").with(|log| log.under("lyrics/songs")).is_empty());
        let gone = open("church");
        gone.with(|log| {
            assert_eq!(log.under("lyrics/songs"), vec![("lyrics/songs/a.txt".to_string(), Entry { at: 100, mtime: 50 })]);
            log.back("lyrics/songs/a.txt", 70);
            assert_eq!(log.get("lyrics/songs/a.txt"), Some(Entry { at: 101, mtime: 0 }), "newer than what it takes back");
            assert!(!log.covers("lyrics/songs/a.txt", 0));
            // A path's entry goes after KEEP_MS.
            log.add("shared/x", Entry { at: 100 + KEEP_MS, mtime: 1 });
        });
        assert_eq!(gone.with(|log| (log.get("lyrics/songs-old/b.txt"), log.get("lyrics/songs/a.txt").is_some())), (None, true));
        let _ = std::fs::remove_file(file);
    }
}
