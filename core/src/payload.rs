//! Bus payloads are JSON, like KV values (public/payload.js is the browser/Node half). Zenoh's per-sample encoding
//! marks the exceptions: application/octet-stream is raw bytes (binary streams), text/* (or zenoh/string) a string.
//! A payload with no meaningful encoding (zenoh/bytes, the default of every Zenoh client) that is not valid JSON
//! came from a foreign client and is read leniently as text, then bytes, so
//! `z_get -s hub/ext/restart -p lyrics` names the extension "lyrics".
use serde_json::Value;
use zenoh::bytes::Encoding;

/// The media type of an encoding, lower-case and without its schema/parameters ("" for the defaults).
pub fn media_type(encoding: &Encoding) -> String {
    let s = encoding.to_string();
    let base = s.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if base == "zenoh/bytes" { String::new() } else { base }
}

/// A decoded payload: JSON, text or raw bytes.
pub enum Decoded {
    Null,
    Json(Value),
    Text(String),
    Bytes(Vec<u8>),
}

pub fn decode(data: &[u8], encoding: &Encoding) -> Decoded {
    if data.is_empty() {
        return Decoded::Null;
    }
    let mt = media_type(encoding);
    if mt == "application/octet-stream" {
        return Decoded::Bytes(data.to_vec());
    }
    if mt.starts_with("text/") || mt == "zenoh/string" {
        return Decoded::Text(String::from_utf8_lossy(data).into_owned());
    }
    if let Ok(v) = serde_json::from_slice::<Value>(data) {
        return Decoded::Json(v);
    }
    match std::str::from_utf8(data) {
        Ok(s) => Decoded::Text(s.to_string()),
        Err(_) => Decoded::Bytes(data.to_vec()),
    }
}

/// A payload as JSON, for code that reads fields (bytes become a base64 string).
pub fn json(data: &[u8], encoding: &Encoding) -> Value {
    match decode(data, encoding) {
        Decoded::Null => Value::Null,
        Decoded::Json(v) => v,
        Decoded::Text(s) => Value::String(s),
        Decoded::Bytes(b) => {
            use base64::Engine;
            Value::String(base64::engine::general_purpose::STANDARD.encode(b))
        }
    }
}

/// A payload as text: a decoded string, or the JSON text of any other value ("" for none).
pub fn text(data: &[u8], encoding: &Encoding) -> String {
    match decode(data, encoding) {
        Decoded::Null => String::new(),
        Decoded::Text(s) => s,
        Decoded::Bytes(b) => String::from_utf8_lossy(&b).into_owned(),
        Decoded::Json(Value::String(s)) => s,
        Decoded::Json(v) => v.to_string(),
    }
}

/// A stored value as JSON text: a plain-text value written by another client becomes a string. Runs at trust
/// boundaries (state.json saves and restores), never per delivery.
pub fn as_json(data: &[u8]) -> Value {
    if data.is_empty() {
        return Value::Null;
    }
    serde_json::from_slice(data).unwrap_or_else(|_| Value::String(String::from_utf8_lossy(data).into_owned()))
}
