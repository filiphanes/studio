//! Persistence: every KV key under a core prefix, plus every key under a known extension's own id prefix, is
//! written to data/state.json, at most once per `save_every`, and flushed on a clean shutdown. Extensions opt
//! momentary keys out with `"persist": false` in their property schema. A KV watch keeps `stored` (the file's
//! content) current; it also keeps saved keys of an extension that is disabled or no longer present (its
//! registration is never removed), so nothing is lost by turning an extension off.
//!
//! keymap/<command id> is the operator's key override for one command ([combo], [] unbinds it).
//! channel/<ext>/<id> are the channels operators create: user configuration, so they persist like config.
//!
//! state.json from the NATS era (keys with "." separators, no "format") is migrated once on load, its addresses
//! included (migrate.rs); the original file is kept next to it as state.json.v1.
use crate::keyexpr::{covers, is_valid_kv_key};
use crate::kv::Kv;
use crate::payload::as_json;
use crate::{info, warn};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const CORE_PERSIST: [&str; 5] = ["layout/", "config/", "channel/", "timer/", "keymap/"];
pub const FORMAT: u64 = 2;

fn has_core_prefix(key: &str) -> bool {
    CORE_PERSIST.iter().any(|p| key.starts_with(p))
}

/// Core prefixes, and an extension's own keys minus the ones its schema says not to persist. The watch's first
/// per-delivery test: it runs before any value work.
pub fn persisted(key: &str, exts: &HashMap<String, Vec<String>>) -> bool {
    if has_core_prefix(key) {
        return true;
    }
    let Some((ext_id, _)) = key.split_once('/') else { return false };
    match exts.get(ext_id) {
        Some(ephemeral) => !ephemeral.iter().any(|p| covers(p, key)),
        None => false,
    }
}

struct State {
    stored: BTreeMap<String, Vec<u8>>,
    exts: HashMap<String, Vec<String>>,
    armed: bool,
}

#[derive(Clone)]
pub struct Persist {
    file: PathBuf,
    every: Duration,
    kv: Kv,
    st: Arc<Mutex<State>>,
    _watch: Arc<Mutex<Option<zenoh::pubsub::Subscriber<()>>>>,
}

impl Persist {
    pub fn new(file: PathBuf, every: Duration, kv: Kv) -> Self {
        Persist {
            file,
            every,
            kv,
            st: Arc::new(Mutex::new(State { stored: BTreeMap::new(), exts: HashMap::new(), armed: false })),
            _watch: Arc::new(Mutex::new(None)),
        }
    }

    /// Reads state.json (migrating a v1 file once) and restores the core prefixes into the KV.
    /// `namespaces`: the top-level names an address may start with (core prefixes and extension folders), for
    /// the migration of addresses inside values.
    pub async fn load(&self, namespaces: &[String]) {
        let raw = match std::fs::read(&self.file) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(e) => return warn!("could not read {}: {e}", self.file.display()),
        };
        let doc: Value = match serde_json::from_slice(&raw) {
            Ok(v) => v,
            Err(e) => return warn!("could not read {}: {e}", self.file.display()),
        };
        let format = doc.get("format").and_then(Value::as_u64).unwrap_or(1);
        let mut kv: Map<String, Value> = doc.get("kv").and_then(Value::as_object).cloned().unwrap_or_default();
        if format < FORMAT {
            let backup = self.file.with_extension("json.v1");
            if !backup.exists() {
                if let Err(e) = std::fs::write(&backup, &raw) {
                    return warn!("could not back up {} before migrating it: {e}", self.file.display());
                }
            }
            // The saved keys name their namespaces too, so an extension that is not installed now still counts.
            let mut known: Vec<String> = namespaces.to_vec();
            known.extend(kv.keys().filter_map(|k| k.split('.').next()).map(String::from));
            known.sort();
            known.dedup();
            kv = crate::migrate::migrate_state(kv, &known);
            info!("migrated {} to key expressions (the original is {})", self.file.display(), backup.display());
        }
        let mut n = 0;
        let mut restore = Vec::new();
        {
            let mut st = self.st.lock().unwrap();
            for (key, value) in kv {
                if !is_valid_kv_key(&key) {
                    continue;
                }
                let bytes = serde_json::to_vec(&value).unwrap_or_default();
                if has_core_prefix(&key) {
                    restore.push((key.clone(), bytes.clone()));
                }
                st.stored.insert(key, bytes);
            }
        }
        for (key, bytes) in restore {
            if self.kv.put_raw(&key, bytes).await.is_ok() {
                n += 1;
            }
        }
        if format < FORMAT {
            self.save(); // write the migrated file at once: the next start reads format 2
        }
        info!("restored {n} persisted KV entries from {}", self.file.file_name().unwrap_or_default().to_string_lossy());
    }

    /// Records an extension's `"persist": false` key patterns (every discovered extension, never removed).
    pub fn register(&self, ext_id: &str, ephemeral: Vec<String>) {
        self.st.lock().unwrap().exts.insert(ext_id.to_string(), ephemeral);
    }

    /// Puts an extension's saved keys back into the (memory-only) storage before its backend starts.
    pub async fn restore(&self, ext_id: &str) {
        let prefix = format!("{ext_id}/");
        let candidates: Vec<(String, Vec<u8>)> = {
            let st = self.st.lock().unwrap();
            let ephemeral = st.exts.get(ext_id).cloned().unwrap_or_default();
            st.stored.iter().filter(|(k, _)| k.starts_with(&prefix) && !ephemeral.iter().any(|p| covers(p, k))).map(|(k, v)| (k.clone(), v.clone())).collect()
        };
        if candidates.is_empty() {
            return;
        }
        let present: std::collections::HashSet<String> = self.kv.keys(&format!("{ext_id}/**")).await.into_iter().collect();
        let mut n = 0;
        for (key, value) in candidates {
            if present.contains(&key) {
                continue;
            }
            let json = serde_json::to_vec(&as_json(&value)).unwrap_or_default();
            if self.kv.put_raw(&key, json).await.is_ok() {
                n += 1;
            }
        }
        if n > 0 {
            info!("restored {n} persisted KV entries for {ext_id}");
        }
    }

    /// Follows the KV after load, the default-layout seeding and the extensions' restore pass. Values are kept as
    /// delivered: no JSON work happens on a delivery.
    pub async fn start(&self) -> anyhow::Result<()> {
        let me = self.clone();
        let sub = self.kv.watch("**", move |c| me.update(&c.key, c.value, c.deleted)).await?;
        *self._watch.lock().unwrap() = Some(sub);
        Ok(())
    }

    fn update(&self, key: &str, value: Vec<u8>, deleted: bool) {
        let mut st = self.st.lock().unwrap();
        if !persisted(key, &st.exts) {
            return;
        }
        if deleted {
            if st.stored.remove(key).is_none() {
                return;
            }
        } else {
            if st.stored.get(key).is_some_and(|old| *old == value) {
                return;
            }
            st.stored.insert(key.to_string(), value);
        }
        if !st.armed {
            st.armed = true;
            let me = self.clone();
            let every = self.every;
            tokio::spawn(async move {
                tokio::time::sleep(every).await;
                me.save();
            });
        }
    }

    /// Reads the persisted keys straight from the storage and saves: used on shutdown, so the file never depends
    /// on how far the watch got.
    pub async fn flush(&self) {
        let exts = self.st.lock().unwrap().exts.clone();
        let current: BTreeMap<String, Vec<u8>> = self.kv.entries("**").await.into_iter().filter(|e| persisted(&e.key, &exts)).map(|e| (e.key, e.value)).collect();
        {
            let mut st = self.st.lock().unwrap();
            let exts = st.exts.clone();
            st.stored.retain(|k, _| current.contains_key(k) || !persisted(k, &exts));
            for (k, v) in current {
                st.stored.insert(k, v);
            }
        }
        self.save();
    }

    /// Writes state.json atomically. Values become JSON here (as_json): a plain-text foreign value is a string.
    pub fn save(&self) {
        let stored = {
            let mut st = self.st.lock().unwrap();
            st.armed = false;
            st.stored.clone()
        };
        let kv: Map<String, Value> = stored.into_iter().map(|(k, v)| (k, as_json(&v))).collect();
        let doc = serde_json::json!({ "format": FORMAT, "savedAt": now_iso(), "kv": kv });
        let result = serde_json::to_vec_pretty(&doc).map_err(anyhow::Error::from).and_then(|b| write_atomic(&self.file, &b));
        if let Err(e) = result {
            warn!("could not persist state: {e}");
        }
    }
}

pub fn write_atomic(file: &std::path::Path, data: &[u8]) -> anyhow::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = file.with_extension("tmp");
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, file)?;
    Ok(())
}

pub fn now_iso() -> String {
    let d = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // civil-from-days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3600, (rem / 60) % 60, rem % 60, d.subsec_millis())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persisted_keys() {
        let mut exts = HashMap::new();
        exts.insert("media".to_string(), vec!["media/*/live".to_string()]);
        exts.insert("lyrics".to_string(), vec![]);
        assert!(persisted("layout/worship", &exts));
        assert!(persisted("config/ext/media", &exts));
        assert!(persisted("media/main/file", &exts));
        assert!(!persisted("media/main/live", &exts));
        assert!(!persisted("media/main/live/title", &exts));
        assert!(persisted("lyrics/index", &exts));
        assert!(!persisted("unknown/x", &exts));
        assert!(!persisted("presence/x", &exts));
        assert!(!persisted("lyrics", &exts));
    }

    #[test]
    fn iso_time() {
        let s = now_iso();
        assert_eq!(s.len(), 24);
        assert!(s.ends_with('Z'));
    }
}
