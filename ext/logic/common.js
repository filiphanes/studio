/**
 * Shared by the Logic panel and its backend tests: the empty rule, the rule check and value labels.
 * The engine itself lives in backend.js (createLogicEngine), the panel help explains the format, and the
 * rule keys and the record format of a parameter link live in public/link-rule.js:
 *
 *   { name, enabled, in: { <alias>: "<key>" | ["<key>", <default>] }, out: { <alias>: "<key>" }, code }
 *
 * A key is a Zenoh key expression: state (`media/main/live`, public/keyexpr.js keyKind) or a bus key (a stream,
 * with an `@` chunk: `dmx/@frame`). A key that still starts with `kv/` (the grammar before docs/MESH.md "Rule 2")
 * is refused: the state key is the key itself. The code reads inp.<alias>, writes out.<alias> (undefined
 * writes nothing) and may keep values in `state` between runs; `now` is the hub clock in ms.
 */
import { isValidKey } from '#keyexpr';

/** A fresh, disabled rule. The editor is the only place code is authored. */
export function emptyRule(name = 'New function') {
  return { name, enabled: false, in: {}, out: {}, code: '' };
}

// The engine's own rules (backend.js assertIdent/assertKey), checked here before a save.
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const BANNED = new Set(['__proto__', 'prototype', 'constructor']);

export const isAlias = (s) => typeof s === 'string' && IDENT_RE.test(s) && !BANNED.has(s);
/** A rule's input or output: one Zenoh key, no wildcards (public/keyexpr.js), not in the retired kv/ subtree. */
export const isRuleKey = (s) => isValidKey(s) && !isRetiredKey(s);

/** A key in the grammar before keys lost their `kv/` prefix (docs/MESH.md "Rule 2"). */
export const isRetiredKey = (s) => typeof s === 'string' && s.startsWith('kv/');

/** The input spec's key and default: "key" or ["key", default]. */
export const inputOf = (spec) => (Array.isArray(spec) ? { key: spec[0], hasDefault: true, def: spec[1] } : { key: spec, hasDefault: false, def: undefined });

/**
 * What keeps a rule from being saved, as [{ field, message key }]: names, aliases and keys the engine would
 * refuse. An empty array is a valid rule (the code itself compiles in the backend).
 */
export function ruleProblems(rule) {
  const out = [];
  if (!String(rule?.name ?? '').trim()) out.push({ field: 'name', key: 'problem.name' });
  if (String(rule?.code ?? '').length > 20000) out.push({ field: 'code', key: 'problem.code' });
  for (const side of ['in', 'out']) {
    for (const [alias, spec] of Object.entries(rule?.[side] ?? {})) {
      if (!isAlias(alias)) out.push({ field: `${side}.${alias}`, key: 'problem.alias' });
      const key = side === 'in' ? inputOf(spec).key : spec;
      if (!isRuleKey(key)) out.push({ field: `${side}.${alias}`, key: 'problem.key' });
    }
  }
  return out;
}

/** A record from before in/out (input[...] and return), which the backend no longer runs. */
export const isLegacyRule = (rule) => rule !== null && typeof rule === 'object' && !('in' in rule) && !('out' in rule);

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
