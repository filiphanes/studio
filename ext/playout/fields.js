/**
 * The table `edit` descriptors of playout's records and keys: the shared ones (@studio/schemas), written to KV with the
 * error shown. Used by the Channels, Inputs, Outputs and Layers panels.
 */
import * as schemas from '@studio/schemas';
import { isObj } from '@studio/util';

/** A standalone key (a layer's own label, not a field of one record). */
export const valueEdit = (ctx, { key, value, message }) => schemas.valueEdit(key, value, (next) => ctx.kv.write(key, next, { message }));

/** One field of a record: the owner merges it into the current value (an empty value removes it). */
export function fieldEdit(ctx, { key, record, prop, message }) {
  if (!key || !isObj(record)) return null;
  return schemas.fieldEdit(schemas.formOf(key), record, prop, (value) => ctx.kv.write(key, { [prop]: value === undefined ? null : value }, { merge: true, message }));
}
