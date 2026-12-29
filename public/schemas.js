/**
 * Browser binding for extension-declared JSON Schemas (import-mapped as `@studio/schemas`).
 *
 * Manifests are already fetched once per revision by public/extensions.js; this module flattens their
 * `properties`, `commands` and `events` into resolvable entries and resolves one address at a time:
 *
 *   schemaFor('media/program/volume')    → { extId: 'media', kind: 'kv', pattern, schema } | null  (a property)
 *   commandSchemaFor('media.playPause')  → { extId: 'media', kind: 'command', pattern, schema, def } | null (its input)
 *   busSchemaFor('playout/main/@meter')   → { extId: 'playout', kind: 'bus', pattern, schema } | null (a stream)
 *   linkRecords()                        → read-only records whose fields can feed another extension's links
 *   linkTargets(kv)                      → those records resolved to concrete keys (the link menu's suggestions)
 *   schemaT(extId)                       → (key, params) => translated label in the owner's catalog
 *   formOf(key)                          → a declared key as a form: { schema, root, t, readOnly } | null
 *   parametersOf(key)                    → the live values declared under an object's key, a key each, as one such form | null
 *   commandsOf(key)                      → the commands for that object, [{ id, arg, icon, confirm }] (live-controls.js shows both)
 *   valueEdit(key, value, onCommit), fieldEdit(form, record, prop, onCommit) → a table cell's `edit` (@studio/table)
 *   onSchemasChange(fn)                  → fn(extId): that extension's schemas (or catalogs) changed; re-render its open forms
 *
 * `extensions.js` loads an extension's locale catalogs when its manifest arrives, so `schemaT` can resolve
 * `titleKey`/`descriptionKey` from the schema owner even in a shell panel (the Inspector).
 */
import { extensionInfo, extensionList, extensionTitle, onExtensionsChange } from './extensions.js';
import { t } from './i18n.js';
import { commandsFor, deref, isReadOnly, linkableRecords, matchSchema, parametersBeside, schemaEntries } from './schema-registry.js';

const listeners = new Set();
let entries = [];

const notify = (extId) => {
  for (const fn of [...listeners]) {
    try {
      fn(extId);
    } catch (err) {
      console.error('[schemas] listener failed:', err);
    }
  }
};

const rebuild = () => (entries = schemaEntries(extensionList()));

// What an extension declares, to tell a change from the same record arriving again.
const declarationOf = (ext) => (ext ? JSON.stringify([ext.$defs, ext.properties, ext.commands, ext.events]) : '');
const declared = new Map(extensionList().map((ext) => [ext.id, declarationOf(ext)]));

// Only a declaration (or its catalogs) changing rebuilds: a backend that starts, stops or is disabled, or the same
// record written again, must not re-render open forms.
onExtensionsChange((id, change) => {
  if (!change.manifest) return;
  const next = declarationOf(extensionInfo(id));
  const changed = next !== (declared.get(id) ?? '');
  if (!changed && !change.catalogs) return;
  declared.set(id, next);
  if (changed) rebuild();
  notify(id);
});
rebuild();

/** The current entries (rebuilt when an extension's declaration changes). */
export const schemaList = () => entries;

/** The schema for one KV key, or null. */
export const schemaFor = (key) => matchSchema(entries, 'kv', key);

/** The input schema of one command (`<ext>.<id>`), or null when it declares none. */
export const commandSchemaFor = (id) => matchSchema(entries, 'command', id);

/** The schema for one bus key, or null. */
export const busSchemaFor = (key) => matchSchema(entries, 'bus', key);

/**
 * Read-only records that declare link values (`x-ui.link: true`) and/or a visibility value
 * (`x-ui.link: "visible"`): the live outputs another extension can follow, such as `lyrics/live` or
 * `media/*\/live`. The owner declares which fields are useful links; a consumer never hard-codes them.
 */
export const linkRecords = () => linkableRecords(entries);

/**
 * The declared linkable values resolved to concrete keys: one target per live record,
 * `{ liveKey, label, fields: [{ path, label }], visibility }`. A wildcard record (`media/*\/live`) becomes one
 * target per `channel.<ext>.<id>` record, named with that channel; labels resolve in the owner's catalog.
 * This is the suggestion list a link menu shows (public/schema-form.js), so a new presenter — a live record
 * with `x-ui.link` fields — needs no change here or in any inspector.
 */
export function linkTargets(kv) {
  return linkRecords().flatMap((rec) => {
    const translate = schemaT(rec.extId);
    const title = extensionTitle(rec.extId);
    return recordKeys(kv, rec).map(({ key, channel }) => ({
      liveKey: key,
      label: rec.pattern.includes('*') && channel?.name ? `${title} · ${channel.name}` : title,
      fields: rec.fields.map((f) => {
        const label = f.titleKey ? translate(f.titleKey) : null; // a derived key may have no catalog entry
        return { path: f.path, label: label && label !== f.titleKey ? label : (f.title ?? f.path) };
      }),
      visibility: rec.visibility,
    }));
  });
}

/** The concrete keys one linkable record covers: its pattern, or one key per channel record for a wildcard. */
function recordKeys(kv, rec) {
  if (!rec.pattern.includes('*')) return [{ key: rec.pattern }];
  const keys = new Map(); // live key → the channel record that names it (null for a bare live key)
  const tokens = rec.pattern.split('/');
  if (tokens.length === 3 && tokens[1] === '*') {
    for (const { key: channelKey, value } of kv.entries(`channel/${rec.extId}/*`)) {
      const id = channelKey.slice(`channel/${rec.extId}/`.length);
      keys.set(`${tokens[0]}/${id}/${tokens[2]}`, value);
    }
  }
  for (const { key } of kv.entries(rec.pattern)) if (!keys.has(key)) keys.set(key, null);
  return [...keys].map(([key, channel]) => ({ key, channel }));
}

/** A translator scoped to the schema owner's catalogs (falls back to the shell, like every panel). */
export const schemaT = (extId) => (key, params) => t(key, params, extId);

/** The declared schema of a key as a form: `{ schema, root, t, readOnly }`, or null when it is not declared. */
export function formOf(key) {
  const hit = schemaFor(key);
  if (!hit) return null;
  const root = hit.root ?? hit.schema;
  return { schema: deref(hit.schema, root), root, t: schemaT(hit.extId), readOnly: isReadOnly(hit.schema) };
}

/**
 * The parameters declared under an object's key (`dmx/group/3` → its `master`) as one form of `formOf`'s shape, or null.
 * The value of a property is the key `<key>/<property>`, which its control writes.
 */
export function parametersOf(key) {
  const hit = parametersBeside(entries, key);
  return hit && { schema: hit.schema, root: hit.schema, t: schemaT(hit.extId), readOnly: false };
}

/** The commands an operator can run on the object at `key`: `{ id, arg, icon, confirm }` each. */
export const commandsOf = (key) => commandsFor(entries, key);

/** The table `edit` of a whole key; null when it is not declared or read-only. `onCommit(value)` writes it. */
export function valueEdit(key, value, onCommit) {
  const form = formOf(key);
  if (!form || form.readOnly) return null;
  return { schema: form.schema, root: form.root, value, t: form.t, onCommit };
}

/**
 * The table `edit` of one field of a record, from its key's form (`formOf`, or one of the same shape); null when the
 * field is not declared, or it or the record is read-only. `onCommit(value)` merges it into the record.
 */
export function fieldEdit(form, record, prop, onCommit) {
  const raw = form?.schema?.properties?.[prop];
  if (!raw || !record || form.readOnly) return null;
  const schema = deref(raw, form.root);
  if (isReadOnly(schema)) return null;
  return { schema, root: form.root, value: record[prop], t: form.t, onCommit };
}

/** `fn(extId)` when an extension's declared schemas or its catalogs change; its open forms can re-render. */
export function onSchemasChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
