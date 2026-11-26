package hub

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// NATS subject rules, identical to public/subject.js (the browser and Node backends use that file):
// tokens are separated by "."; in subscriptions "*" matches exactly one token and ">" one or more
// trailing tokens.

// isValidSubject scans the tokens in place: no strings.Split, so the trust-boundary checks that use it
// (isValidKVKey on state.json restore, isKeyToken on a client-supplied id) allocate nothing.
func isValidSubject(s string, wildcards bool) bool {
	if s == "" || len(s) > 255 {
		return false
	}
	start := 0
	for i := 0; i <= len(s); i++ {
		if i < len(s) && s[i] != '.' {
			continue
		}
		t := s[start:i]
		space, wild := scanToken(t)
		if t == "" || space {
			return false
		}
		if wild && (!wildcards || (t != "*" && t != ">") || (t == ">" && i != len(s))) {
			return false
		}
		start = i + 1
	}
	return true
}

// scanToken reports whether a subject token contains a whitespace rune or a wildcard byte. ASCII is the common
// case and is classified byte by byte; other runes are checked with unicode.IsSpace, as before.
func scanToken(t string) (space, wild bool) {
	for i := 0; i < len(t); i++ {
		b := t[i]
		if b < utf8.RuneSelf {
			switch b {
			case ' ', '\t', '\n', '\v', '\f', '\r':
				return true, wild
			case '*', '>':
				wild = true
			}
			continue
		}
		r, size := utf8.DecodeRuneInString(t[i:])
		if unicode.IsSpace(r) {
			return true, wild
		}
		i += size - 1
	}
	return false, wild
}

// matchSubject matches a valid subscription pattern against a subject. Allocation-free.
func matchSubject(pattern, subject string) bool {
	if pattern == subject || pattern == ">" {
		return true
	}
	for {
		var pt, st string
		pi := strings.IndexByte(pattern, '.')
		if pi < 0 {
			pt, pattern = pattern, ""
		} else {
			pt, pattern = pattern[:pi], pattern[pi+1:]
		}
		if pt == ">" {
			return subject != ""
		}
		if subject == "" {
			return false
		}
		si := strings.IndexByte(subject, '.')
		last := si < 0
		if last {
			st, subject = subject, ""
		} else {
			st, subject = subject[:si], subject[si+1:]
		}
		if pt != "*" && pt != st {
			return false
		}
		if pi < 0 {
			return last
		}
		if last {
			// pattern has more tokens than the subject: only a trailing ">" could still match, and it needs a token
			return false
		}
	}
}

// covers reports whether pattern matches subject or any subject under it: "media.*.live" covers
// "media.main.live" and "media.main.live.title". It is matchSubject(pattern, subject) ||
// matchSubject(pattern+".>", subject) without building the second pattern, so a persistence check on a hot
// key allocates nothing. Both arguments are valid subjects (the pattern may carry trailing wildcards).
func covers(pattern, subject string) bool {
	if pattern == subject || pattern == ">" {
		return true
	}
	for {
		pi := strings.IndexByte(pattern, '.')
		var pt string
		if pi < 0 {
			pt, pattern = pattern, ""
		} else {
			pt, pattern = pattern[:pi], pattern[pi+1:]
		}
		if pt == ">" {
			return subject != ""
		}
		if subject == "" {
			return false
		}
		si := strings.IndexByte(subject, '.')
		last := si < 0
		var st string
		if last {
			st, subject = subject, ""
		} else {
			st, subject = subject[:si], subject[si+1:]
		}
		if pt != "*" && pt != st {
			return false
		}
		if pi < 0 {
			// the pattern is exhausted: an exact match, or the key continues under it
			return true
		}
		if last {
			return false // the pattern has a token the key does not
		}
	}
}

// isKeyToken reports whether s can be one token of a KV key: non-empty, no "." (which would add a level), and
// inside the KV alphabet (no wildcard, whitespace or punctuation). Boundary check for an id a client supplies,
// e.g. hub.layout.reset's body.ID, so "<prefix>."+s names exactly one key.
func isKeyToken(s string) bool {
	return s != "" && !strings.Contains(s, ".") && isValidKVKey("k."+s)
}

// isValidKVKey also applies JetStream KV's key alphabet, since every KV key is a message subject in the bucket.
func isValidKVKey(key string) bool {
	if !isValidSubject(key, false) {
		return false
	}
	for i := 0; i < len(key); i++ {
		c := key[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == '/' || c == '=' || c == '.') {
			return false
		}
	}
	return true
}
