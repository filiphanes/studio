//! Key expression rules, identical to public/keyexpr.js (browser panels and Node backends use that file, checked
//! against the same cases): chunks are separated by "/"; in patterns "*" matches exactly one chunk and "**" zero
//! or more chunks (Zenoh's semantics). `$`, `?` and `#` are never part of a key (Zenoh reserves them).
//!
//! A chunk that starts with "@" is verbatim (Zenoh 1.x): only the same chunk matches it, and neither "*" nor "**"
//! ever does, so `lyrics/**` never matches `lyrics/@search` (docs/MESH.md "Rule 2").

/// A valid key or (with `wildcards`) pattern: non-empty chunks without whitespace or reserved characters, "*" and
/// "**" only as whole chunks, and never "**/**" (Zenoh's canonical form).
pub fn is_valid_key(s: &str, wildcards: bool) -> bool {
    if s.is_empty() || s.len() > 1024 {
        return false;
    }
    let mut prev_double = false;
    for chunk in s.split('/') {
        if chunk.is_empty() || chunk.chars().any(|c| c.is_whitespace() || c == '$' || c == '?' || c == '#') {
            return false;
        }
        if chunk.contains('*') {
            if !wildcards || (chunk != "*" && chunk != "**") || (chunk == "**" && prev_double) {
                return false;
            }
        }
        prev_double = chunk == "**";
    }
    true
}

/// Whether a chunk is verbatim: it starts with "@", and only the same chunk matches it.
pub fn is_verbatim(chunk: &str) -> bool {
    chunk.starts_with('@')
}

/// Matches a valid pattern against a key.
pub fn match_key(pattern: &str, key: &str) -> bool {
    if pattern == key {
        return true;
    }
    if pattern == "**" {
        return !key.split('/').any(is_verbatim);
    }
    let p: Vec<&str> = pattern.split('/').collect();
    let k: Vec<&str> = key.split('/').collect();
    match_chunks(&p, &k)
}

fn match_chunks(p: &[&str], k: &[&str]) -> bool {
    match p.first() {
        None => k.is_empty(),
        Some(&"**") => {
            // "**" spans any run of chunks up to the first verbatim one, never across it.
            let rest = &p[1..];
            for i in 0..=k.len() {
                if match_chunks(rest, &k[i..]) {
                    return true;
                }
                if i < k.len() && is_verbatim(k[i]) {
                    return false;
                }
            }
            false
        }
        Some(&chunk) => {
            !k.is_empty() && (if chunk == "*" { !is_verbatim(k[0]) } else { chunk == k[0] }) && match_chunks(&p[1..], &k[1..])
        }
    }
}

/// Whether `pattern` matches `key` or any key under it: "media/*/live" covers "media/main/live" and
/// "media/main/live/title".
pub fn covers(pattern: &str, key: &str) -> bool {
    if match_key(pattern, key) {
        return true;
    }
    let p: Vec<&str> = pattern.split('/').collect();
    let k: Vec<&str> = key.split('/').collect();
    // The key continues under a match of the whole pattern: some prefix of the key matches it.
    (1..k.len()).any(|n| match_chunks(&p, &k[..n]))
}

/// How specific a pattern is: more literal chunks, then more chunks, then fewer wildcards. As `specificity` of
/// public/schema-registry.js.
pub fn specificity(pattern: &str) -> (usize, usize, std::cmp::Reverse<usize>) {
    let (mut all, mut wild) = (0, 0);
    for chunk in pattern.split('/') {
        all += 1;
        wild += usize::from(chunk == "*" || chunk == "**");
    }
    (all - wild, all, std::cmp::Reverse(wild))
}

/// Whether some key is covered by both patterns.
pub fn overlap(a: &str, b: &str) -> bool {
    fn both(a: &[&str], b: &[&str]) -> bool {
        match (a.first(), b.first()) {
            (None, _) | (_, None) => true, // the shorter one covers everything under it
            (Some(&"**"), _) => both(&a[1..], b) || both(a, &b[1..]),
            (_, Some(&"**")) => both(a, &b[1..]) || both(&a[1..], b),
            (Some(x), Some(y)) => (x == y || *x == "*" || *y == "*") && both(&a[1..], &b[1..]),
        }
    }
    both(&a.split('/').collect::<Vec<_>>(), &b.split('/').collect::<Vec<_>>())
}

/// One chunk of a KV key: letters, digits and - _ = . (no separator, wildcard, whitespace or punctuation).
/// Boundary check for an id that becomes one chunk of a key (an extension folder, an agent name), so "<prefix>/"+s
/// names exactly one key.
pub fn is_key_chunk(s: &str) -> bool {
    !s.is_empty() && s.len() <= 255 && s.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'=' | b'.'))
}

/// A KV key: a valid key (no wildcards) whose every chunk is in the KV alphabet.
pub fn is_valid_kv_key(key: &str) -> bool {
    is_valid_key(key, false) && key.split('/').all(is_key_chunk)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validity() {
        for ok in ["a", "a/b", "lyrics/index", "media/main/live", "a-b_c/d.e"] {
            assert!(is_valid_key(ok, false), "{ok}");
        }
        for bad in ["", "a//b", "/a", "a/", "a b", "a/*", "a/**", "a$b", "a?b", "a#b"] {
            assert!(!is_valid_key(bad, false), "{bad}");
        }
        for ok in ["*", "**", "a/*", "a/**", "a/*/c", "**/c", "a/**/c"] {
            assert!(is_valid_key(ok, true), "{ok}");
        }
        for bad in ["a*", "a/b*", "***", "**/**", "a/**/**"] {
            assert!(!is_valid_key(bad, true), "{bad}");
        }
    }

    #[test]
    fn matching() {
        assert!(match_key("a/*", "a/b"));
        assert!(!match_key("a/*", "a/b/c"));
        assert!(!match_key("a/*", "a"));
        assert!(match_key("a/**", "a/b/c"));
        assert!(match_key("a/**", "a"));
        assert!(match_key("**", "x/y"));
        assert!(match_key("a/**/c", "a/c"));
        assert!(match_key("a/**/c", "a/b/x/c"));
        assert!(!match_key("a/**/c", "a/b/x/d"));
        assert!(match_key("*/b", "a/b"));
        assert!(!match_key("a/b", "a/b/c"));
    }

    #[test]
    fn verbatim_chunks() {
        assert!(!match_key("a/**", "a/@s"));
        assert!(!match_key("a/**", "a/b/@m"));
        assert!(!match_key("**", "a/@s"));
        assert!(!match_key("a/*", "a/@s"));
        assert!(!match_key("a/**/c", "a/@x/c"));
        assert!(match_key("a/*/@m", "a/b/@m"));
        assert!(match_key("a/@s", "a/@s"));
        assert!(match_key("a/@command/*", "a/@command/next"));
        assert!(match_key("a/@command/**", "a/@command/x/y"));
        assert!(!match_key("a/@command/**", "a/@command/@x"));
        assert!(is_valid_key("a/@s", false));
        assert!(!is_valid_key("a/@*", true));
    }

    #[test]
    fn covering() {
        assert!(covers("media/*/live", "media/main/live"));
        assert!(covers("media/*/live", "media/main/live/title"));
        assert!(!covers("media/*/live", "media/main/file"));
        assert!(covers("displays/status", "displays/status/x/y"));
        assert!(!covers("displays/status", "displays/statusx"));
        assert!(!covers("a/b/c", "a/b"));
    }

    #[test]
    fn kv_keys() {
        assert!(is_valid_kv_key("layout/worship"));
        assert!(is_valid_kv_key("ograf/main/lower-third/data/name"));
        assert!(!is_valid_kv_key("layout/wor ship"));
        assert!(!is_valid_kv_key("layout/*"));
        assert!(!is_valid_kv_key("a/b%c"));
        assert!(is_key_chunk("worship"));
        assert!(!is_key_chunk("a/b"));
        assert!(!is_key_chunk(""));
    }
}
