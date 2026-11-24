/**
 * Layer/source keys: a stable, human-readable identifier for one RenderTarget.
 *
 * The key is the source's name slugified (`Lead vocals` → `lead-vocals`). It is what bus subjects
 * and presenter targets address (`ograf.<renderer>.<key>.data.text`), so external apps keep working
 * when the source changes layer. The numeric layer is a property of the source (its draw order), and
 * the OGraf Server API keeps using RenderTargets `{ "layer": n }` for specification compatibility.
 */

const MAX = 48;

/** Slugify a display name into a NATS-subject-safe key (ASCII, lower case, dashes). */
export function slugify(name) {
  const base = String(name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX)
    .replace(/-+$/g, '');
  // A purely numeric key would be ambiguous with the legacy layer-number alias.
  if (!base) return 'layer';
  return /^\d+$/.test(base) ? `layer-${base}` : base;
}

/** `slug`, or `slug-2`, `slug-3`… when another source already uses it. */
export function uniqueKey(name, used) {
  const keys = used instanceof Set ? used : new Set(used);
  const base = slugify(name);
  if (!keys.has(base)) return base;
  for (let i = 2; ; i++) {
    const suffix = `-${i}`;
    const key = `${base.slice(0, MAX - suffix.length).replace(/-+$/g, '')}${suffix}`;
    if (!keys.has(key)) return key;
  }
}
