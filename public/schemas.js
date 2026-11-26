/**
 * Browser binding for extension-declared JSON Schemas (import-mapped as `@studio/schemas`).
 *
 * Manifests are already fetched once per revision by public/extensions.js; this module flattens their
 * `properties`, `commands` and `events` into resolvable entries and resolves one address at a time:
 *
 *   schemaFor('media.program.volume')    → { extId: 'media', kind: 'kv', pattern, schema } | null  (a property)
 *   commandSchemaFor('media.playPause')  → { extId: 'media', kind: 'command', pattern, schema, def } | null (its input)
 *   busSchemaFor('dmx.main.output')      → { extId: 'dmx', kind: 'bus', pattern, schema } | null   (a stream)
 *   linkRecords()                        → read-only records whose fields can feed another extension's links
 *   schemaT(extId)                       → (key, params) => translated label in the owner's catalog
 *   onSchemasChange(fn)                  → schemas (or their catalogs) changed; re-render open forms
 *
 * `extensions.js` loads an extension's locale catalogs when its manifest arrives, so `schemaT` can resolve
 * `titleKey`/`descriptionKey` from the schema owner even in a shell panel (the KV Browser).
 */
import { extensionList, onExtensionsChange } from './extensions.js';
import { t } from './i18n.js';
import { linkableRecords, matchSchema, schemaEntries } from './schema-registry.js';

const listeners = new Set();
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

const rebuild = () => (entries = schemaEntries(extensionList()));

// Only a declaration (or its catalogs) changing rebuilds; status-only updates (pid, uptime) must not re-render
// open forms.
onExtensionsChange((_id, change) => {
  if (!change.manifest && !change.state) return;
  rebuild();
  notify();
});
rebuild();

/** The current entries (rebuilt when an extension's declaration changes). */
export const schemaList = () => entries;

/** The schema for one KV key, or null. */
export const schemaFor = (key) => matchSchema(entries, 'kv', key);

/** The input schema of one command (`<ext>.<id>`), or null when it declares none. */
export const commandSchemaFor = (id) => matchSchema(entries, 'command', id);

/** The schema for one bus subject, or null. */
export const busSchemaFor = (subject) => matchSchema(entries, 'bus', subject);

/**
 * Read-only records that declare link values (`x-ui.link`) and/or a visibility value
 * (`x-ui.visibility`): the live outputs another extension can follow, such as `lyrics.live` or
 * `media.*.live`. The owner declares which fields are useful links; a consumer never hard-codes them.
 */
export const linkRecords = () => linkableRecords(entries);

/** A translator scoped to the schema owner's catalogs (falls back to the shell, like every panel). */
export const schemaT = (extId) => (key, params) => t(key, params, extId);

/** Fired when a manifest or a catalog arrives; open generated forms can re-render labels. */
export function onSchemasChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
