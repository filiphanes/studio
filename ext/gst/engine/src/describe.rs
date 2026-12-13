//! Self-description (docs/MESH.md "Self-description"): the engine answers for its extension as a Node backend does
//! (sdk/node/describe.js), from the folder it was built from (build.rs embeds it), so an agent that never had
//! `ext/gst` lists the engine, admits it, stores its domain and serves its UI.
//!
//!   gst/@info        { contract, id, version, hash, kind, caps, urls }
//!   gst/@manifest    the resolved manifest
//!   gst/@ui/<path>   a file of the folder
//!   node/gst/<zid>   held once the engine is ready
//!
//! Every gst node answers the same keys: they describe the extension, not the node.
use std::collections::BTreeMap;
use std::sync::Arc;
use zenoh::bytes::Encoding;

const DESCRIPTION: &str = include_str!(concat!(env!("OUT_DIR"), "/description.json"));

pub struct Description {
    pub id: String,
    info: String,
    manifest: String,
    files: BTreeMap<String, Vec<u8>>,
}

fn base64(text: &str) -> Option<Vec<u8>> {
    let value = |c: u8| match c {
        b'A'..=b'Z' => Some(c - b'A'),
        b'a'..=b'z' => Some(c - b'a' + 26),
        b'0'..=b'9' => Some(c - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    };
    let bytes: Vec<u8> = text.bytes().filter(|c| *c != b'=').collect();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        let v: Vec<u8> = chunk.iter().map(|c| value(*c)).collect::<Option<_>>()?;
        let n = v.iter().enumerate().fold(0u32, |acc, (i, x)| acc | (u32::from(*x) << (18 - 6 * i)));
        out.extend_from_slice(&n.to_be_bytes()[1..chunk.len()]);
    }
    Some(out)
}

impl Description {
    /// The embedded description, or None when the build had none (no Node at build time).
    pub fn embedded() -> Option<Self> {
        Self::parse(DESCRIPTION)
    }

    fn parse(text: &str) -> Option<Self> {
        let value: serde_json::Value = serde_json::from_str(text).ok()?;
        let id = value["info"]["id"].as_str()?.to_string();
        let files = value["files"].as_object()?.iter().filter_map(|(rel, data)| Some((rel.clone(), base64(data.as_str()?)?))).collect();
        Some(Self { id, info: value["info"].to_string(), manifest: value["manifest"].to_string(), files })
    }

    pub fn hash(&self) -> String {
        serde_json::from_str::<serde_json::Value>(&self.info).ok().and_then(|v| v["hash"].as_str().map(str::to_string)).unwrap_or_default()
    }
}

/// The three queryables, kept while the engine runs.
pub struct Served {
    _queryables: Vec<zenoh::query::Queryable<()>>,
}

pub async fn serve(session: &zenoh::Session, description: Arc<Description>) -> anyhow::Result<Served> {
    let id = description.id.clone();
    let mut queryables = Vec::new();
    for (key, body) in [(format!("{id}/@info"), description.info.clone()), (format!("{id}/@manifest"), description.manifest.clone())] {
        let reply_key = key.clone();
        queryables.push(
            session
                .declare_queryable(&key)
                .callback(move |query| {
                    use zenoh::Wait;
                    let _ = query.reply(&reply_key, body.clone()).encoding(Encoding::APPLICATION_JSON).wait();
                })
                .await
                .map_err(|err| anyhow::anyhow!("cannot declare {key}: {err}"))?,
        );
    }
    let prefix = format!("{id}/@ui/");
    let key = format!("{prefix}**");
    queryables.push(
        session
            .declare_queryable(&key)
            .callback(move |query| {
                use zenoh::Wait;
                let key = query.key_expr().as_str().to_string();
                let rel = key.strip_prefix(&prefix).unwrap_or_default();
                let _ = match description.files.get(rel) {
                    Some(bytes) => query.reply(&key, bytes.clone()).wait(),
                    None => query.reply_err(format!("{rel} not found")).wait(),
                };
            })
            .await
            .map_err(|err| anyhow::anyhow!("cannot declare {key}: {err}"))?,
    );
    Ok(Served { _queryables: queryables })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_embedded_description_is_the_folder() {
        let d = Description::embedded().expect("the build rendered the description (Node is installed)");
        assert_eq!(d.id, "gst");
        assert_eq!(d.hash().len(), 16);
        let manifest: serde_json::Value = serde_json::from_str(&d.manifest).unwrap();
        assert_eq!(manifest["id"], "gst");
        assert!(manifest["locales"].as_array().unwrap().iter().any(|l| l == "en"));
        let en: serde_json::Value = serde_json::from_slice(&d.files["locales/en.json"]).unwrap();
        assert!(en.is_object());
        assert!(!d.files.keys().any(|k| k.starts_with("engine/") || k.starts_with("bin/")));
    }

    #[test]
    fn base64_decodes() {
        assert_eq!(base64("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(base64("aGk=").unwrap(), b"hi");
        assert_eq!(base64("").unwrap(), b"");
        assert!(base64("a$==").is_none());
    }
}
