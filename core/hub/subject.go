package hub

import (
	"strings"
	"unicode"
)

// NATS subject rules, identical to public/subject.js (the browser and Node backends use that file):
// tokens are separated by "."; in subscriptions "*" matches exactly one token and ">" one or more
// trailing tokens.

func isValidSubject(s string, wildcards bool) bool {
	if s == "" || len(s) > 255 {
		return false
	}
	parts := strings.Split(s, ".")
	for i, t := range parts {
		if t == "" || strings.IndexFunc(t, unicode.IsSpace) >= 0 {
			return false
		}
		if strings.ContainsAny(t, "*>") {
			if !wildcards || (t != "*" && t != ">") || (t == ">" && i != len(parts)-1) {
				return false
			}
		}
	}
	return true
}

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

// isValidKVKey also applies JetStream KV's key alphabet, since every KV key is a message subject in the bucket.
func isValidKVKey(key string) bool {
	if !isValidSubject(key, false) {
		return false
	}
	for _, c := range key {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == '/' || c == '=' || c == '.') {
			return false
		}
	}
	return true
}
