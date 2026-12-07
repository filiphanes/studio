//! The one-time migration of a NATS-era state.json (format 1): keys used "." as the separator, and so did the
//! addresses stored inside values. Keys become key expressions ("lyrics.index" → "lyrics/index"); inside values,
//! the places that hold an address are converted too:
//!
//!   - `address`, `target` and `source` fields (rundown cue actions, parameter links)
//!   - the value of a link key (<ext>/…/link/<field>: "bible.live#ref" → "bible/live#ref")
//!   - quoted address literals in a Logic function's `code` ('lyrics.index', "bus:media.main.live")
//!
//! An address is converted only when its first token names a known namespace (a core prefix or an extension
//! folder), so a file name or a sentence is never touched. The part after "#" (a field path) keeps its dots.
use serde_json::{Map, Value};

const CORE: [&str; 12] = ["layout", "config", "channel", "timer", "keymap", "presence", "event", "command", "hub", "ext", "panel", "shared"];

fn known(ns: &str, namespaces: &[String]) -> bool {
    CORE.contains(&ns) || namespaces.iter().any(|n| n == ns)
}

/// "lyrics.live#text" → "lyrics/live#text"; "bus:media.main.live" → "bus:media/main/live"; anything else as is.
pub fn convert_address(s: &str, namespaces: &[String]) -> String {
    let (marker, rest) = if let Some(r) = s.strip_prefix("bus:") {
        ("bus:", r)
    } else if let Some(r) = s.strip_prefix('$') {
        ("$", r)
    } else {
        ("", s)
    };
    let (head, tail) = match rest.split_once('#') {
        Some((h, t)) => (h, Some(t)),
        None => (rest, None),
    };
    let first = head.split('.').next().unwrap_or("");
    if !head.contains('.') || head.contains('/') || head.contains(char::is_whitespace) || !known(first, namespaces) {
        return s.to_string();
    }
    let mut out = format!("{marker}{}", head.replace('.', "/").replace("/>", "/**"));
    if let Some(t) = tail {
        out.push('#');
        out.push_str(t);
    }
    out
}

/// Quoted address literals inside JavaScript source.
pub fn convert_code(code: &str, namespaces: &[String]) -> String {
    let re = regex::Regex::new(r#"(['"`])((?:bus:|\$)?[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_=*>-]+)+(?:#[^'"`\s]*)?)(['"`])"#).unwrap();
    re.replace_all(code, |c: &regex::Captures| {
        if c[1] != c[3] {
            return c[0].to_string();
        }
        format!("{}{}{}", &c[1], convert_address(&c[2], namespaces), &c[3])
    })
    .into_owned()
}

fn walk(v: &mut Value, namespaces: &[String]) {
    match v {
        Value::Object(map) => {
            for (k, child) in map.iter_mut() {
                match (k.as_str(), &*child) {
                    ("address" | "target" | "source", Value::String(s)) => *child = Value::String(convert_address(s, namespaces)),
                    ("code", Value::String(s)) => *child = Value::String(convert_code(s, namespaces)),
                    _ => walk(child, namespaces),
                }
            }
        }
        Value::Array(list) => list.iter_mut().for_each(|c| walk(c, namespaces)),
        _ => {}
    }
}

pub fn migrate_state(kv: Map<String, Value>, namespaces: &[String]) -> Map<String, Value> {
    let mut out = Map::new();
    for (key, mut value) in kv {
        let key = key.replace('.', "/");
        let is_link = key.split('/').rev().nth(1) == Some("link");
        match &value {
            Value::String(s) if is_link => value = Value::String(convert_address(s, namespaces)),
            _ => walk(&mut value, namespaces),
        }
        out.insert(key, value);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ns() -> Vec<String> {
        ["lyrics", "bible", "media", "ograf"].iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn addresses() {
        assert_eq!(convert_address("lyrics.index", &ns()), "lyrics/index");
        assert_eq!(convert_address("bible.live#ref2", &ns()), "bible/live#ref2");
        assert_eq!(convert_address("media.channel.live#position.x", &ns()), "media/channel/live#position.x");
        assert_eq!(convert_address("bus:media.main.live", &ns()), "bus:media/main/live");
        assert_eq!(convert_address("clip.mp4", &ns()), "clip.mp4");
        assert_eq!(convert_address("media.mp4 file", &ns()), "media.mp4 file");
        assert_eq!(convert_address("lyrics/index", &ns()), "lyrics/index");
    }

    #[test]
    fn code() {
        assert_eq!(convert_code(r#"return {test: input["bible.blank"]};"#, &ns()), r#"return {test: input["bible/blank"]};"#);
        assert_eq!(convert_code("return { 'media.bg.volume': input['media.program.volume'] * 0.7 };", &ns()), "return { 'media/bg/volume': input['media/program/volume'] * 0.7 };");
        assert_eq!(convert_code("const x = 'a.b'; Math.max(1.5, 2)", &ns()), "const x = 'a.b'; Math.max(1.5, 2)");
    }

    #[test]
    fn state() {
        let mut kv = Map::new();
        kv.insert("ograf.main.biblia.link.text".into(), json!("bible.live#text"));
        kv.insert("rundown.list.a".into(), json!({ "items": [{ "actions": [{ "address": "lyrics.song", "value": "x.y" }] }] }));
        kv.insert("layout.worship".into(), json!({ "tree": { "panel": "ograf/graphics" } }));
        let out = migrate_state(kv, &ns());
        assert_eq!(out["ograf/main/biblia/link/text"], json!("bible/live#text"));
        assert_eq!(out["rundown/list/a"]["items"][0]["actions"][0]["address"], json!("lyrics/song"));
        assert_eq!(out["rundown/list/a"]["items"][0]["actions"][0]["value"], json!("x.y"));
        assert_eq!(out["layout/worship"]["tree"]["panel"], json!("ograf/graphics"));
    }
}
