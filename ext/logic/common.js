/**
 * Shared by the Logic panel and its backend tests: rule keys, the empty rule and value labels.
 * The reactive contract itself lives in backend.js and the panel help.
 */
export const RULE_PREFIX = 'logic.rule.';

export const ruleKey = (id) => `${RULE_PREFIX}${id}`;

/** A fresh, disabled rule. The editor is the only place code is authored. */
export function emptyRule(name = 'New function') {
  return { name, enabled: false, code: 'return {};' };
}

/** A short JSON-ish preview for a chip: never throws. */
export function preview(value) {
  if (value === undefined) return '—';
  if (value === null) return 'null';
  if (typeof value === 'string') return value.length > 56 ? `…${value.slice(-54)}` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const text = JSON.stringify(value);
    if (text == null) return String(value);
    return text.length > 56 ? `${text.slice(0, 54)}…` : text;
  } catch {
    return String(value);
  }
}

/** `key` / `bus:subject` for an output label. */
export function outputLabel(out) {
  return out.kind === 'bus' ? `bus:${out.address}` : out.address;
}
