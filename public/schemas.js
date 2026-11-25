/**
 * Browser binding for extension-declared JSON Schemas (import-mapped as `@studio/schemas`).
 *
 * Manifests are already fetched once per revision by public/extensions.js; this module flattens their
 * `properties`, `commands` and `events` into resolvable entries and resolves one address at a time:
 *
 *   schemaFor('media.program.volume')    → { extId: 'media', kind: 'kv', pattern, schema } | null  (a property)
 *   commandSchemaFor('media.playPause')  → { extId: 'media', kind: 'command', pattern, schema, def } | null (its input)
 *   busSchemaFor('dmx.main.output')      → { extId: 'dmx', kind: 'bus', pattern, schema } | null   (a stream)
 *   schemaT(extId)                       → (key, params) => translated label in the owner's catalog
 *   onSchemasChange(fn)                  → schemas (or their catalogs) changed; re-render open forms
 *
 * `extensions.js` loads an extension's locale catalogs when its manifest arrives, so `schemaT` can resolve
 * `titleKey`/`descriptionKey` from the schema owner even in a shell panel (the KV Browser).
 */
import { extensionList, onExtensionsChange } from './extensions.js';
import { t } from './i18n.js';
import { matchSchema, schemaEntries } from './schema-registry.js';

const listeners = new Set();
let stamp = '';
let entries = [];

const notify = () => {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch (err) {
      console.error('[schemas] listener failed:', err);
    }
  }
};

const rebuild = () => {
  const list = extensionList();
  // The manifest arrives after the ext.<id> status, so the revision alone would not notice it (the
  // declarations' key lists are part of the stamp). A UI save bumps rev; a new/removed entry changes the keys.
  const keys = (o) => (o && typeof o === 'object' ? Object.keys(o).join(',') : '');
  const next = list.map((e) => `${e.id}:${e.rev ?? ''}:${keys(e.properties)}:${keys(e.commands)}:${keys(e.events)}`).join('|');
  if (next !== stamp) {
    stamp = next;
    entries = schemaEntries(list);
  }
  return entries;
};

onExtensionsChange(() => {
  const before = stamp;
  rebuild();
  if (stamp !== before) notify(); // status-only updates (pid, uptime) must not rebuild open forms
});
rebuild();

/** The current entries (rebuilt lazily when an extension's manifest revision changes). */
export const schemaList = () => rebuild();

/** The schema for one KV key, or null. */
export const schemaFor = (key) => matchSchema(rebuild(), 'kv', key);

/** The input schema of one command (`<ext>.<id>`), or null when it declares none. */
export const commandSchemaFor = (id) => matchSchema(rebuild(), 'command', id);

/** The schema for one bus subject, or null. */
export const busSchemaFor = (subject) => matchSchema(rebuild(), 'bus', subject);

/** A translator scoped to the schema owner's catalogs (falls back to the shell, like every panel). */
export const schemaT = (extId) => (key, params) => t(key, params, extId);

/** Fired when a manifest or a catalog arrives; open generated forms can re-render labels. */
export function onSchemasChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
