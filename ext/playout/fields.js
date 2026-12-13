/**
 * The table `edit` descriptor for one field of a playout record.
 *
 * A table cell is editable only when the record's manifest schema declares the field and neither the record nor
 * the field is read-only. The table renders the JSON-schema control (text, number, enum select, checkbox, …);
 * this module owns the merge/CAS write back to the record key. Used by the Channels, Inputs and Outputs panels.
 */
import { deref, isReadOnly } from '@studio/schema-registry';
import { schemaFor, schemaT } from '@studio/schemas';

/** The table `edit` descriptor for a standalone key (a layer's own label, not a field of one record). */
export function valueEdit(ctx, { key, value, message }) {
  const hit = schemaFor(key);
  if (!hit || isReadOnly(hit.schema)) return null;
  return {
    schema: hit.schema,
    root: hit.root ?? hit.schema,
    value,
    t: schemaT(hit.extId),
    onCommit: (next) => writeValue(ctx, key, next, message),
  };
}

/** Write one key: the owner applies it, or the error is shown. */
async function writeValue(ctx, key, value, message) {
  await ctx.kv.put(key, value).catch((err) => ctx.toast?.(err.message ?? message, 'error'));
}

export function fieldEdit(ctx, { key, record, prop, message }) {
  if (!key || !record || typeof record !== 'object') return null;
  const hit = schemaFor(key);
  if (!hit || isReadOnly(hit.schema)) return null;
  const raw = hit.schema?.properties?.[prop];
  if (!raw) return null;
  const schema = deref(raw, hit.root ?? hit.schema);
  if (isReadOnly(schema)) return null;
  return {
    schema,
    root: hit.root ?? hit.schema,
    value: record[prop],
    t: schemaT(hit.extId),
    onCommit: (value) => writeField(ctx, key, prop, value, message),
  };
}

/** Change one field of the record: the owner merges it into the current value (an empty value removes it). */
async function writeField(ctx, key, prop, value, message) {
  await ctx.kv.put(key, { [prop]: value === undefined ? null : value }, { merge: true }).catch((err) => ctx.toast?.(err.message ?? message, 'error'));
}
