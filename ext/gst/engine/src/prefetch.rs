//! Folders an output node keeps copied ahead (docs/MESH.md "Files"): `gst/<node>/prefetch` =
//! `{ "folders": ["<ns>/<path>", …] }`, set like a spec (kv::serve_set). Every file under them on any agent is
//! mirrored into this engine's files folder in the background, so a clip taken straight to program plays from a copy
//! that is already here instead of waiting in `loading`. The folders are listed again when a file in them changes on
//! an agent (its `event/<ns>/file`) and once a minute (a file copied onto an agent's disk by hand). Their copies
//! are never evicted to make room (mirror.rs), but follow their sources like any other copy.
//!
//! Progress is `gst/<node>/prefetch/status`: `{ state, folders, files, bytes, copied, failed, since }`, `state` being
//! `copying`, `current` or `error` (some file could not be copied: `failed` lists them, at most 20).
use crate::kv::{self, Bus, Event};
use crate::mirror::{self, Mirror};
use serde_json::{Value as Json, json};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

pub const KEY: &str = "gst/prefetch";
pub const STATUS: &str = "gst/prefetch/status";
const MAX_FOLDERS: usize = 32;
/// Folders below a prefetched one that are listed too.
const DEPTH: usize = 8;
const RESCAN: Duration = Duration::from_secs(60);
/// Changes this close together are one pass.
const SETTLE: Duration = Duration::from_millis(300);
const MAX_FAILED: usize = 20;

/// The folders of a `gst/prefetch` value, checked: Err says what is wrong.
pub fn folders(value: &Json) -> Result<Vec<String>, String> {
    let obj = value.as_object().ok_or("expected { folders: [\"<ns>/<path>\", …] }")?;
    if let Some(other) = obj.keys().find(|k| *k != "folders") {
        return Err(format!("unknown field {other:?}"));
    }
    let list = obj.get("folders").and_then(Json::as_array).ok_or("expected { folders: [\"<ns>/<path>\", …] }")?;
    if list.len() > MAX_FOLDERS {
        return Err(format!("at most {MAX_FOLDERS} folders"));
    }
    let mut out = Vec::new();
    for f in list {
        let f = f.as_str().ok_or("a folder is a string")?.trim_matches('/');
        mirror::check_rel(f).map_err(|_| format!("{f:?} is not a folder under the files folder (<ns>/<path>)"))?;
        if !out.iter().any(|o: &String| o == f) {
            out.push(f.to_string());
        }
    }
    Ok(out)
}

/// Whether `rel` is under one of `folders` (or is one).
pub fn covers(folders: &[String], rel: &str) -> bool {
    folders.iter().any(|f| rel == f || rel.strip_prefix(f.as_str()).is_some_and(|rest| rest.starts_with('/')))
}

enum Msg {
    Config(Vec<String>),
    Changed(String),
}

/// Follows `gst/prefetch` and keeps its folders copied, for the life of the engine.
pub async fn run(bus: Bus, mirror: Arc<Mirror>, clock: tokio::sync::watch::Receiver<Option<crate::clock::ClockSample>>) {
    let (tx, mut rx) = mpsc::unbounded_channel::<Msg>();
    let (events_tx, mut events) = mpsc::unbounded_channel();
    tokio::spawn({
        let bus = bus.clone();
        async move {
            if let Err(err) = kv::watch(bus, KEY, events_tx).await {
                tracing::warn!(%err, "the watch of gst/prefetch ended");
            }
        }
    });
    tokio::spawn({
        let tx = tx.clone();
        async move {
            while let Some(event) = events.recv().await {
                let Event::Change(change) = event else { continue };
                let list = change.value.as_ref().filter(|v| !v.is_null()).map(folders).unwrap_or(Ok(Vec::new()));
                match list {
                    Ok(list) => {
                        let _ = tx.send(Msg::Config(list));
                    }
                    Err(err) => tracing::warn!(%err, "gst/prefetch is not valid; ignored"),
                }
            }
        }
    });
    // A write, delete or rename on an agent: `event/<ns>/file` { data: { op, path, from? } }.
    let changes = tx.clone();
    let subscriber = bus
        .session
        .declare_subscriber("event/*/file")
        .callback(move |sample| {
            let ns = sample.key_expr().as_str().split('/').nth(1).unwrap_or_default().to_string();
            let Ok(event) = serde_json::from_slice::<Json>(&sample.payload().to_bytes()) else { return };
            for field in ["path", "from"] {
                if let Some(path) = event["data"][field].as_str() {
                    let _ = changes.send(Msg::Changed(format!("{ns}/{}", path.trim_start_matches('/'))));
                }
            }
        })
        .await;
    let _subscriber = match subscriber {
        Ok(s) => Some(s),
        Err(err) => {
            tracing::warn!(%err, "cannot follow the agents' file events; prefetched folders are listed once a minute");
            None
        }
    };
    drop(tx);

    let mut folders: Vec<String> = Vec::new();
    let mut had_status = false;
    let mut next = tokio::time::Instant::now() + RESCAN;
    loop {
        let due;
        tokio::select! {
            msg = rx.recv() => match msg {
                None => return,
                Some(Msg::Config(list)) => {
                    due = list != folders || !list.is_empty();
                    folders = list;
                }
                Some(Msg::Changed(rel)) => due = covers(&folders, &rel),
            },
            _ = tokio::time::sleep_until(next) => due = true,
        }
        if !due {
            continue;
        }
        // Let a burst (an upload of many files, a folder renamed) settle into one pass.
        let settle = tokio::time::sleep(SETTLE);
        tokio::pin!(settle);
        loop {
            tokio::select! {
                _ = &mut settle => break,
                msg = rx.recv() => match msg {
                    None => return,
                    Some(Msg::Config(list)) => folders = list,
                    Some(Msg::Changed(_)) => {}
                },
            }
        }
        next = tokio::time::Instant::now() + RESCAN;
        mirror.set_prefetched(folders.clone());
        if folders.is_empty() {
            if had_status {
                let _ = kv::delete_key(&bus, STATUS).await;
                had_status = false;
            }
            continue;
        }
        had_status = true;
        let since = match *clock.borrow() {
            Some(sample) => crate::clock::local_ms() + sample.offset_ms,
            None => crate::domain::wall_ms(),
        };
        pass(&bus, &mirror, &folders, since).await;
    }
}

/// One pass: lists the folders on the agents and copies what is not current here.
async fn pass(bus: &Bus, mirror: &Mirror, folders: &[String], since: f64) {
    let mut files = std::collections::BTreeMap::new();
    for folder in folders {
        files.extend(mirror.list(folder, DEPTH).await);
    }
    let bytes: u64 = files.values().map(|(_, m)| m.size).sum();
    let status = |state: &str, copied: usize, failed: &[Json]| {
        json!({ "state": state, "folders": folders, "files": files.len(), "bytes": bytes, "copied": copied, "failed": failed, "since": since })
    };
    let write = |value: Json| async move {
        if let Err(err) = kv::put_json(bus, STATUS, &value).await {
            tracing::warn!(%err, "cannot write gst/prefetch/status");
        }
    };
    let (mut copied, mut failed) = (0usize, Vec::new());
    let mut announced = false;
    for (rel, source) in &files {
        if !announced {
            // Only a pass that has something to copy says `copying`; a current one goes straight to its result.
            let path = mirror::local_path(&mirror.root, rel);
            let current = std::fs::metadata(&path).ok().and_then(|md| {
                let mtime = md.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
                Some(md.len() == source.1.size && mtime == source.1.mtime)
            });
            if current != Some(true) {
                write(status("copying", copied, &failed)).await;
                announced = true;
            }
        }
        match mirror.ensure_from(rel, Some(source.clone())).await {
            Ok(true) => {
                copied += 1;
                write(status("copying", copied, &failed)).await;
            }
            Ok(false) => {}
            Err(err) => {
                tracing::warn!(file = %rel, %err, "prefetch");
                if failed.len() < MAX_FAILED {
                    failed.push(json!({ "file": rel, "error": err }));
                }
            }
        }
    }
    write(status(if failed.is_empty() { "current" } else { "error" }, copied, &failed)).await;
    if copied > 0 || !failed.is_empty() {
        tracing::info!(files = files.len(), copied, failed = failed.len(), "prefetch pass");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folders_are_checked() {
        assert_eq!(folders(&json!({ "folders": ["ograf/media/", "shared/clips", "ograf/media"] })).unwrap(), vec!["ograf/media", "shared/clips"]);
        assert_eq!(folders(&json!({ "folders": [] })).unwrap(), Vec::<String>::new());
        for bad in [json!([]), json!({}), json!({ "folders": ["a/../b"] }), json!({ "folders": [".hidden"] }), json!({ "folders": [1] }), json!({ "folders": [], "x": 1 })] {
            assert!(folders(&bad).is_err(), "{bad}");
        }
        assert!(folders(&json!({ "folders": vec!["a/b"; MAX_FOLDERS + 1] })).is_err(), "too many");
    }

    #[test]
    fn a_folder_covers_what_is_below_it() {
        let f = vec!["ograf/media".to_string()];
        assert!(covers(&f, "ograf/media"));
        assert!(covers(&f, "ograf/media/a.mp4"));
        assert!(covers(&f, "ograf/media/x/y.png"));
        assert!(!covers(&f, "ograf/media2/a.mp4"));
        assert!(!covers(&f, "ograf/a.mp4"));
    }
}
