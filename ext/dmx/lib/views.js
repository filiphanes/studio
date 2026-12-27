/**
 * The pure view math of lib/objects.js: which view to show, the record kinds a schema references, and the ids a
 * press-and-swipe covers. No DOM and no imports, so Node tests can import it (lib/objects.js re-exports every name).
 */

export const VIEWS = ['tiles', 'table'];

/** The view to show: the saved one when the panel offers it, else the panel's default, else its first. */
export function pickView(saved, views = VIEWS, fallback = views[0]) {
  if (views.includes(saved)) return saved;
  return views.includes(fallback) ? fallback : views[0];
}

/** The kind of record a field's number names (`x-ui.pick: "dmx/<kind>/*"`: a fixture, a channel type, a group…), or null. */
export const refKind = (schema) => /^dmx\/([^/]+)\/\*$/.exec(schema?.['x-ui']?.pick ?? '')?.[1] ?? null;

/**
 * The record kinds a schema references (refKind), in the shared definitions (`$defs`) it uses too. The others are left
 * out: they are the fields of other records.
 */
export function refKinds(schema) {
  const out = new Set();
  const followed = new Set();
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const kind = refKind(node);
    if (kind) out.add(kind);
    if (typeof node.$ref === 'string' && !followed.has(node.$ref)) {
      followed.add(node.$ref);
      walk(schema.$defs?.[node.$ref.replace('#/$defs/', '')]);
    }
    for (const [key, v] of Object.entries(node)) if (key !== '$defs') walk(v);
  };
  walk(schema);
  return out;
}

/** Ids in the record's id order between two tile positions, with the selection they extend (press-and-swipe). */
export function swipeIds(order, from, to, { add = false, base = [] } = {}) {
  const lo = Math.max(0, Math.min(from, to));
  const hi = Math.min(order.length - 1, Math.max(from, to));
  const ids = order.slice(lo, hi + 1);
  return add ? [...new Set([...base, ...ids])] : ids;
}
