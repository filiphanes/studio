/**
 * The pure math of a table of records (public/record-table.js): the order and the shape of the columns that a declared
 * schema gives, and a value as cell text. No DOM and no imports, so Node tests can import it.
 */

/**
 * The order of a record's fields as columns: `fields` first (as given), then `name`, then fields with `x-ui.order`,
 * then the rest as declared. `properties` is a form root's field map.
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
 * Grid track and alignment of a field's column: names and references (`x-ui.pick`) stretch, numbers are narrow and right.
 * The low end of a track is what the values need, and the small share keeps the numbers there until the names have room.
 */
export function columnShape(prop, schema) {
  const s = schema ?? {};
  const ref = !!s['x-ui']?.pick;
  const numeric = !ref && (s.type === 'number' || s.type === 'integer' || s.type === 'array');
  const width = prop === 'name' || ref ? 'minmax(80px, 1fr)' : numeric ? `minmax(${s['x-ui']?.unit ? 56 : 44}px, .25fr)` : s.type === 'boolean' ? 'minmax(36px, .2fr)' : 'minmax(56px, .7fr)';
  return { width, align: numeric ? 'right' : 'left', mono: numeric, sortable: s.type !== 'array' };
}

/** A cell's text with the field's unit (`x-ui.unit`: "1 Hz", "2 s"). */
export const withUnit = (text, unit) => (text !== '' && unit ? `${text} ${unit}` : text);

/**
 * A field's value as cell text: an option by its label (`labelOf(value)`), a list by its length, an object of plain
 * values as "0 / 4 / 0", a number in the unit it is shown in (`x-ui.factor`).
 */
export function valueText(schema, value, labelOf = String) {
  const ui = schema?.['x-ui'] ?? {};
  if (value == null || value === '') return '';
  if (Array.isArray(schema?.enum)) return labelOf(value);
  if (typeof value === 'boolean') return value ? '✓' : '';
  if (Array.isArray(value)) return String(value.length);
  if (typeof value === 'object') {
    const plain = schema?.properties && Object.values(value).every((v) => typeof v !== 'object');
    return plain ? Object.keys(schema.properties).map((k) => value[k] ?? 0).join(' / ') : JSON.stringify(value);
  }
  return withUnit(String(typeof value === 'number' && ui.factor ? Number((value * ui.factor).toFixed(3)) : value), ui.unit);
}
