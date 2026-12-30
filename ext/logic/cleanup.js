/**
 * `logic.cleanup` contributions: a record's owner declares the generated parameter links (`public/link-rule.js`
 * `linkRule`) that point into its records, so Logic can prune them when a record is gone. An entry is
 *
 *   { "object": "dmx/effect/{id}", "target": "dmx/effect/{id}/@follow/**" }
 *
 * `{id}` stands for the same key chunk in both templates, the record's key matches `object`, and the link's target
 * matches `target` as a key expression (`*` and `**`). Only rules carrying a generated `link: { target, source }` are
 * cleaned; hand-written rules and records from other formats are left alone.
 */
import { isObj } from '@studio/util';

const TOKEN = /\{([A-Za-z0-9_-]+)\}|\*\*|\*/g;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function compile(template) {
  let source = '^';
  let last = 0;
  const names = [];
  for (const m of String(template).matchAll(TOKEN)) {
    source += esc(template.slice(last, m.index));
    if (m[1]) {
      names.push(m[1]);
      source += '([^/]+)';
    } else if (m[0] === '**') source += '.*';
    else source += '[^/]*';
    last = m.index + m[0].length;
  }
  source += `${esc(template.slice(last))}$`;
  return { regex: new RegExp(source), names };
}

/** The `{name}` variables of `text` matched against `template`, or null. Repeated placeholders must agree. */
export function matchTemplate(template, text) {
  if (typeof template !== 'string' || typeof text !== 'string') return null;
  const { regex, names } = compile(template);
  const m = regex.exec(text);
  if (!m) return null;
  const vars = {};
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (Object.hasOwn(vars, name) && vars[name] !== m[i + 1]) return null;
    vars[name] = m[i + 1];
  }
  return vars;
}

/** `template` with every `{name}` filled from `vars`; wildcards stay as they are. Null when a variable is missing. */
export function fillTemplate(template, vars) {
  let ok = true;
  const out = String(template).replace(/\{([A-Za-z0-9_-]+)\}/g, (_, name) => {
    if (typeof vars?.[name] !== 'string') {
      ok = false;
      return '';
    }
    return vars[name];
  });
  return ok ? out : null;
}

/** The KV watch pattern that sees the records an `object` template names: its placeholders become `*`. */
export const watchPatternOf = (template) => String(template).replace(/\{[A-Za-z0-9_-]+\}/g, '*');

/** A manifest's valid `logic.cleanup` entries, with the owning extension's id. */
export function cleanupEntries(manifest, extension = manifest?.id ?? '') {
  const point = manifest?.contributes?.['logic.cleanup'];
  if (!isObj(point)) return [];
  const out = [];
  for (const [id, entry] of Object.entries(point)) {
    if (!isObj(entry) || typeof entry.object !== 'string' || !entry.object || typeof entry.target !== 'string' || !entry.target) continue;
    out.push({ extension, id, object: entry.object, target: entry.target });
  }
  return out;
}

/** Every `logic.cleanup` entry in the catalog (`Map` or iterable of `catalog/<ext>` records). */
export function cleanupSpecs(catalogs) {
  const out = [];
  const entries = catalogs instanceof Map ? catalogs.entries() : Object.entries(catalogs ?? {});
  for (const [id, rec] of entries) {
    const manifest = rec?.manifest ?? (isObj(rec) && isObj(rec.contributes) ? rec : null);
    if (manifest) out.push(...cleanupEntries(manifest, manifest.id ?? id));
  }
  return out;
}

/** The link target of a generated parameter-link rule, or null for any other rule. */
export const linkTargetOf = (rule) => (isObj(rule) && isObj(rule.link) && typeof rule.link.target === 'string' && typeof rule.link.source === 'string' ? rule.link.target : null);

/**
 * Whether the show really has no record `key`. A read that fails says nothing, and neither does an empty one when no storage
 * answered: then `witness`, a key that is stored, is missing too.
 */
export async function isGone(fetch, key, witness) {
  try {
    if ((await fetch(key)) !== undefined || (await fetch(witness)) === undefined) return false;
    return (await fetch(key)) === undefined;
  } catch {
    return false;
  }
}

/** The object key (and variables) a generated link rule targets under `spec`, or null when it is not that kind of link. */
export function cleanupTarget(spec, rule) {
  const target = linkTargetOf(rule);
  if (!target) return null;
  const vars = matchTemplate(spec.target, target);
  if (!vars) return null;
  const key = fillTemplate(spec.object, vars);
  return key ? { key, vars } : null;
}
