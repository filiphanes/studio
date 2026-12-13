//! The state files' CBOR (RFC 8949) subset, as an RFC 8742 CBOR sequence: a header item, then entries.
//!
//!   header  [ "studio-state", <format> ]          array(2) of a text string and an unsigned integer
//!   entry   [ <key>, <value bytes> | null, <timestamp bytes> ]
//!                                                 array(3): a text string, a byte string or null (deleted: a
//!                                                 tombstone), and the write's Zenoh timestamp (persist.rs)
//!
//! The value is the stored payload exactly as the KV holds it (JSON text), so neither saving nor loading parses a
//! value. Only what the files use is implemented: anything else reads as the end of the file.

const ARRAY_2: u8 = 0x82;
const ARRAY_3: u8 = 0x83;
const NULL: u8 = 0xf6;
const UINT: u8 = 0;
const BYTES: u8 = 2;
const TEXT: u8 = 3;
pub const MAGIC: &str = "studio-state";

fn head(buf: &mut Vec<u8>, major: u8, len: u64) {
    let m = major << 5;
    match len {
        0..=23 => buf.push(m | len as u8),
        24..=0xff => buf.extend_from_slice(&[m | 24, len as u8]),
        0x100..=0xffff => {
            buf.push(m | 25);
            buf.extend_from_slice(&(len as u16).to_be_bytes());
        }
        0x1_0000..=0xffff_ffff => {
            buf.push(m | 26);
            buf.extend_from_slice(&(len as u32).to_be_bytes());
        }
        _ => {
            buf.push(m | 27);
            buf.extend_from_slice(&len.to_be_bytes());
        }
    }
}

fn head_len(len: u64) -> u64 {
    match len {
        0..=23 => 1,
        24..=0xff => 2,
        0x100..=0xffff => 3,
        0x1_0000..=0xffff_ffff => 5,
        _ => 9,
    }
}

/// The encoded size of `header(format)`.
pub fn header_len(format: u64) -> u64 {
    1 + head_len(MAGIC.len() as u64) + MAGIC.len() as u64 + head_len(format)
}

/// The encoded size of `entry` for a key, a value (None: deleted) and a timestamp, without encoding it.
pub fn entry_len(key_len: usize, value_len: Option<usize>, ts_len: usize) -> u64 {
    let (k, v, t) = (key_len as u64, value_len.map(|v| v as u64), ts_len as u64);
    1 + head_len(k) + k + v.map_or(1, |v| head_len(v) + v) + head_len(t) + t
}

pub fn header(buf: &mut Vec<u8>, format: u64) {
    buf.push(ARRAY_2);
    head(buf, TEXT, MAGIC.len() as u64);
    buf.extend_from_slice(MAGIC.as_bytes());
    head(buf, UINT, format);
}

/// One entry: a value, or None for a deleted key, and the write's timestamp.
pub fn entry(buf: &mut Vec<u8>, key: &str, value: Option<&[u8]>, ts: &[u8]) {
    buf.push(ARRAY_3);
    head(buf, TEXT, key.len() as u64);
    buf.extend_from_slice(key.as_bytes());
    match value {
        Some(v) => {
            head(buf, BYTES, v.len() as u64);
            buf.extend_from_slice(v);
        }
        None => buf.push(NULL),
    }
    head(buf, BYTES, ts.len() as u64);
    buf.extend_from_slice(ts);
}

/// Reads one file. `pos` is where the last complete item ends: a crash during an append leaves a torn item after
/// it, which the caller cuts off.
pub struct Reader<'a> {
    data: &'a [u8],
    pub pos: usize,
}

impl<'a> Reader<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Reader { data, pos: 0 }
    }

    pub fn at_end(&self) -> bool {
        self.pos >= self.data.len()
    }

    fn byte(&self, at: &mut usize) -> Option<u8> {
        let b = *self.data.get(*at)?;
        *at += 1;
        Some(b)
    }

    fn take(&self, at: &mut usize, n: u64) -> Option<&'a [u8]> {
        let n = usize::try_from(n).ok()?;
        let end = at.checked_add(n)?;
        let s = self.data.get(*at..end)?;
        *at = end;
        Some(s)
    }

    fn head(&self, at: &mut usize, major: u8) -> Option<u64> {
        let b = self.byte(at)?;
        if b >> 5 != major {
            return None;
        }
        let n = |s: &[u8]| s.iter().fold(0u64, |acc, &x| (acc << 8) | x as u64);
        match b & 0x1f {
            v @ 0..=23 => Some(v as u64),
            24 => self.take(at, 1).map(n),
            25 => self.take(at, 2).map(n),
            26 => self.take(at, 4).map(n),
            27 => self.take(at, 8).map(n),
            _ => None,
        }
    }

    fn text(&self, at: &mut usize) -> Option<&'a str> {
        let len = self.head(at, TEXT)?;
        std::str::from_utf8(self.take(at, len)?).ok()
    }

    /// The header's format, or None when the file does not start with one.
    pub fn header(&mut self) -> Option<u64> {
        let mut at = self.pos;
        if self.byte(&mut at)? != ARRAY_2 || self.text(&mut at)? != MAGIC {
            return None;
        }
        let format = self.head(&mut at, UINT)?;
        self.pos = at;
        Some(format)
    }

    /// The next entry, or None at the end or at an item that is torn or not an entry (`pos` stays before it).
    pub fn entry(&mut self) -> Option<(&'a str, Option<&'a [u8]>, &'a [u8])> {
        let mut at = self.pos;
        if self.byte(&mut at)? != ARRAY_3 {
            return None;
        }
        let key = self.text(&mut at)?;
        let value = if self.data.get(at) == Some(&NULL) {
            at += 1;
            None
        } else {
            let len = self.head(&mut at, BYTES)?;
            Some(self.take(&mut at, len)?)
        };
        let len = self.head(&mut at, BYTES)?;
        let ts = self.take(&mut at, len)?;
        self.pos = at;
        Some((key, value, ts))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TS: &[u8] = &[0, 0, 0, 1, 0, 0, 0, 0, 7];

    #[test]
    fn round_trip() {
        let big = vec![b'x'; 70_000];
        let mut buf = Vec::new();
        header(&mut buf, 4);
        entry(&mut buf, "layout/a", Some(b"{\"id\":\"a\"}"), TS);
        entry(&mut buf, "dmx/gm", None, TS);
        entry(&mut buf, "dmx/cue/1/1.5", Some(&big), TS);
        let mut r = Reader::new(&buf);
        assert_eq!(r.header(), Some(4));
        assert_eq!(r.entry(), Some(("layout/a", Some(&b"{\"id\":\"a\"}"[..]), TS)));
        assert_eq!(r.entry(), Some(("dmx/gm", None, TS)));
        assert_eq!(r.entry(), Some(("dmx/cue/1/1.5", Some(&big[..]), TS)));
        assert_eq!(r.entry(), None);
        assert!(r.at_end());
    }

    #[test]
    fn sizes_match_the_encoding() {
        let mut buf = Vec::new();
        header(&mut buf, 4);
        assert_eq!(buf.len() as u64, header_len(4));
        for (k, v) in [(1, Some(0)), (23, Some(24)), (24, Some(255)), (300, Some(70_000)), (5, None)] {
            let (key, value) = ("k".repeat(k), v.map(|n| vec![b'x'; n]));
            let mut buf = Vec::new();
            entry(&mut buf, &key, value.as_deref(), TS);
            assert_eq!(buf.len() as u64, entry_len(k, v, TS.len()), "key {k}, value {v:?}");
        }
    }

    #[test]
    fn known_bytes() {
        // [ "a", h'31', h'07' ] and [ "b", null, h'07' ], as any CBOR tool writes them
        let mut buf = Vec::new();
        entry(&mut buf, "a", Some(b"1"), &[7]);
        entry(&mut buf, "b", None, &[7]);
        assert_eq!(buf, [0x83, 0x61, b'a', 0x41, b'1', 0x41, 7, 0x83, 0x61, b'b', 0xf6, 0x41, 7]);
    }

    #[test]
    fn torn_tail_stops_before_it() {
        let mut buf = Vec::new();
        header(&mut buf, 4);
        entry(&mut buf, "a/b", Some(b"true"), TS);
        let good = buf.len();
        entry(&mut buf, "a/c", Some(b"\"a longer value\""), TS);
        buf.truncate(buf.len() - 3);
        let mut r = Reader::new(&buf);
        r.header();
        assert!(r.entry().is_some());
        assert_eq!(r.entry(), None);
        assert_eq!(r.pos, good);
        assert!(!r.at_end());
    }

    #[test]
    fn not_a_state_file() {
        assert_eq!(Reader::new(b"{\"format\":2}").header(), None);
        assert_eq!(Reader::new(b"").header(), None);
    }
}
