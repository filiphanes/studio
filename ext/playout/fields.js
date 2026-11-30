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

/** Write one key with a revision CAS; retry once against the freshest cache. */
async function writeValue(ctx, key, value, message) {
  const apply = (entry) => (entry ? ctx.kv.put(key, value, { expect: entry.revision }) : ctx.kv.put(key, value));
  const cur = ctx.kv.entry(key);
  try {
    await apply(cur);
  } catch (err) {
    const fresh = ctx.kv.entry(key);
    if (fresh?.revision !== cur?.revision) {
      try {
        await apply(fresh);
        return;
      } catch (retryErr) {
        return ctx.toast?.(retryErr.message ?? message, 'error');
      }
    }
    ctx.toast?.(err.message ?? message, 'error');
  }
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

/** Merge one field into the current record with a revision CAS; retry once against the freshest cache. */
async function writeField(ctx, key, prop, value, message) {
  const apply = (entry) => ctx.kv.put(key, { ...entry.value, [prop]: value }, { expect: entry.revision });
  const cur = ctx.kv.entry(key);
  if (!cur?.value) return ctx.toast?.(message, 'error');
  try {
    await apply(cur);
  } catch (err) {
    const fresh = ctx.kv.entry(key);
    if (!fresh?.value) return ctx.toast?.(err.message ?? message, 'error');
    if (fresh.revision !== cur.revision) {
      try {
        await apply(fresh);
        return;
      } catch (retryErr) {
        return ctx.toast?.(retryErr.message ?? message, 'error');
      }
    }
    ctx.toast?.(err.message ?? message, 'error');
  }
}
