/**
 * The pure view math of lib/objects.js: which view to show, the order and shape of a record's schema columns, cell
 * text with its unit, the record kinds a schema references, and the ids a press-and-swipe covers. No DOM and no
 * imports, so Node tests can import it (lib/objects.js re-exports every name).
 */

export const VIEWS = ['tiles', 'table'];

/** The view to show: the saved one when the panel offers it, else the panel's default, else its first. */
export function pickView(saved, views = VIEWS, fallback = views[0]) {
  if (views.includes(saved)) return saved;
  return views.includes(fallback) ? fallback : views[0];
}

/**
 * The order of a record's fields as columns: `fields` first (as given), then `name`, then fields with
 * `x-ui.order`, then the rest as declared. `properties` is a form root's field map (its `$ref`s already resolved
 * by public/schemas.js): the hub serves manifests with sorted keys, so the declared order alone would be
 * alphabetical.
 */
export function orderFields(properties, fields = []) {
  const names = Object.keys(properties ?? {});
  const rank = (p) => {
    const i = fields.indexOf(p);
    if (i >= 0) return i - 2e6;
    if (p === 'name') return -1e6;
    const o = properties?.[p]?.['x-ui']?.order;
    return Number.isFinite(o) ? o : 1e6;
  };
  return names.map((p, i) => ({ p, r: rank(p), i })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.p);
}

/**
 * Grid track and alignment of a field's column: names and references stretch, numbers are narrow and right. The low end of
 * a track is what the values need, and the small share keeps the numbers there until the names have room.
 */
export function columnShape(prop, schema) {
  const s = schema ?? {};
  const ref = !!s['x-ui']?.ref;
  const numeric = !ref && (s.type === 'number' || s.type === 'integer' || s.type === 'array');
  if (s['x-ui']?.widget === 'dmxImage') return { width: 'minmax(36px, .2fr)', align: 'center', mono: false, sortable: false };
  const width = prop === 'name' || ref ? 'minmax(80px, 1fr)' : numeric ? `minmax(${s['x-ui']?.unit ? 56 : 44}px, .25fr)` : s.type === 'boolean' ? 'minmax(36px, .2fr)' : 'minmax(56px, .7fr)';
  return { width, align: numeric ? 'right' : 'left', mono: numeric, sortable: s.type !== 'array' };
}

/** A cell's text with the field's unit (`x-ui.unit`: "1 Hz", "2 s"). */
export const withUnit = (text, unit) => (text !== '' && unit ? `${text} ${unit}` : text);

/**
 * The record kinds a schema references (`x-ui.ref`), in the shared definitions (`$defs`) it uses too. The others are left
 * out: they are the fields of other records.
 */
export function refKinds(schema) {
  const out = new Set();
  const followed = new Set();
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (typeof node['x-ui']?.ref === 'string') out.add(node['x-ui'].ref);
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
