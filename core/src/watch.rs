//! Detects changes under the extensions folder by comparing size and mtime of every file. Polling is deliberate:
//! it behaves the same on macOS, Windows and Linux, needs no file descriptor per file, and catches every way
//! editors save. Changes are grouped per top-level folder and debounced (300 ms).
//!
//! It only runs in dev mode (`active`): a show must not restart a backend because a file was saved. While dev
//! mode is off the folder is not even walked; turning it on takes a fresh snapshot, so only files saved from then
//! on reload (a change made meanwhile is picked up by a restart or the Extensions panel's reload).
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, SystemTime};

static IGNORE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(~|\.swp|\.swx|\.crswap)$|\.tmp(\.|$)").unwrap());

type Stamp = (u64, u128);

fn walk(dir: &Path) -> HashMap<String, Stamp> {
    let mut out = HashMap::new();
    fn rec(base: &Path, dir: &Path, out: &mut HashMap<String, Stamp>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "node_modules" {
                continue;
            }
            let path = e.path();
            let rel = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                if !rel.contains('/') {
                    out.insert(format!("{rel}/"), (0, 0)); // a top-level folder appearing or vanishing matters too
                }
                rec(base, &path, out);
            } else if !IGNORE_RE.is_match(&rel) {
                if let Ok(md) = e.metadata() {
                    let mtime = md.modified().ok().and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
                    out.insert(rel, (md.len(), mtime));
                }
            }
        }
    }
    rec(dir, dir, &mut out);
    out
}

/// Polls `dir` every `every` while `active` is set and calls `f` with top-level folder → changed files ("" = the
/// folder itself). Returns the task; abort it to stop.
pub fn spawn<F>(dir: PathBuf, every: Duration, active: Arc<AtomicBool>, f: F) -> Option<tokio::task::JoinHandle<()>>
where
    F: Fn(BTreeMap<String, Vec<String>>) + Send + Sync + 'static,
{
    if every.is_zero() {
        return None;
    }
    Some(tokio::spawn(async move {
        // None while dev mode is off: the snapshot to compare with is taken when it turns on.
        let mut state: Option<HashMap<String, Stamp>> = None;
        let mut pending: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        let mut tick = tokio::time::interval(every);
        let mut debounce: Option<tokio::time::Instant> = None;
        loop {
            let sleep_until = debounce.unwrap_or_else(|| tokio::time::Instant::now() + Duration::from_secs(3600));
            tokio::select! {
                _ = tick.tick() => {
                    if !active.load(Ordering::Relaxed) {
                        state = None;
                        pending.clear();
                        debounce = None;
                        continue;
                    }
                    let d = dir.clone();
                    let next = tokio::task::spawn_blocking(move || walk(&d)).await.unwrap_or_default();
                    let Some(state) = state.as_mut() else {
                        state = Some(next);
                        continue;
                    };
                    let mut changed: Vec<String> = next.iter().filter(|(p, s)| state.get(*p) != Some(s)).map(|(p, _)| p.clone()).collect();
                    changed.extend(state.keys().filter(|p| !next.contains_key(*p)).cloned());
                    *state = next;
                    for p in &changed {
                        let (dir_name, rest) = p.split_once('/').unwrap_or((p.as_str(), ""));
                        pending.entry(dir_name.to_string()).or_default().insert(rest.to_string());
                    }
                    if !changed.is_empty() {
                        debounce = Some(tokio::time::Instant::now() + Duration::from_millis(300));
                    }
                }
                _ = tokio::time::sleep_until(sleep_until), if debounce.is_some() => {
                    debounce = None;
                    if !active.load(Ordering::Relaxed) {
                        pending.clear();
                        continue;
                    }
                    let changes = std::mem::take(&mut pending).into_iter().map(|(k, v)| (k, v.into_iter().collect())).collect();
                    f(changes);
                }
            }
        }
    }))
}
