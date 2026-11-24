/**
 * NATS subject rules for JavaScript (the browser bus client, panels). The Go core has the same rules in
 * core/hub/subject.go, checked against the same cases in subject_test.go.
 *
 *   tokens are separated by "."; in subscriptions "*" matches exactly one token
 *   and ">" matches one or more trailing tokens.
 */
const tokenCache = new Map();

export function tokenize(s) {
  let t = tokenCache.get(s);
  if (!t) {
    if (tokenCache.size > 10_000) tokenCache.clear();
    t = s.split('.');
    tokenCache.set(s, t);
  }
  return t;
}

export function matchSubject(pattern, subject) {
  if (pattern === subject || pattern === '>') return true;
  const p = tokenize(pattern);
  const s = tokenize(subject);
  for (let i = 0; i < p.length; i++) {
    const pt = p[i];
    if (pt === '>') return s.length > i;
    if (i >= s.length) return false;
    if (pt !== '*' && pt !== s[i]) return false;
  }
  return p.length === s.length;
}

export function isValidSubject(s, wildcards = false) {
  if (typeof s !== 'string' || s.length === 0 || s.length > 255) return false;
  const parts = s.split('.');
  for (let i = 0; i < parts.length; i++) {
    const t = parts[i];
    if (!t || /\s/.test(t)) return false;
    if (t.includes('*') || t.includes('>')) {
      if (!wildcards) return false;
      if (t !== '*' && t !== '>') return false;
      if (t === '>' && i !== parts.length - 1) return false;
    }
  }
  return true;
}
