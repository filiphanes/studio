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

/**
 * A stable id from a display name: lower-case ASCII words joined by dashes, with `-2`, `-3`… when `taken`
 * already uses it. `max` bounds the length, `fallback` is used for an empty slug, and `numericPrefix` keeps a
 * purely numeric result from reading like a layer number (`2024` → `layer-2024`).
 */
export function idFrom(name, taken = [], { max = 64, fallback = 'id', numericPrefix = '' } = {}) {
  let base = String(name ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
  if (!base) base = fallback;
  if (numericPrefix && /^\d+$/.test(base)) base = `${numericPrefix}-${base}`;
  const used = taken instanceof Set ? taken : new Set(taken ?? []);
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) {
    const suffix = `-${i}`;
    const id = `${base.slice(0, max - suffix.length).replace(/-+$/g, '')}${suffix}`;
    if (!used.has(id)) return id;
  }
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
