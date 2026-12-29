/**
 * A table of records made from what the manifest declares (import-mapped as `@studio/record-table`): a column per field of
 * the record, edited in place, and a knob per live parameter declared beside it. A panel names only what differs: the
 * order, what is left out, a cell of its own, the row actions.
 *
 *   recordTable(ctx, { keyOf, form, fields, hide, cells, before, after, text, edit, ...the options of createTable })
 *     → { el, table, setRows(rows) }
 *
 *   A row is its record with its `id`: { ...record, id }.
 *   keyOf(row)            the record's KV key; what a cell writes is merged into it
 *   form()                the declared schema of a record (default: `formOf` of the key), asked again for every edit
 *   fields, hide          the first columns, in this order; the fields without a column
 *   cells                 { <field or parameter>: parts of its column }, over the generated ones
 *   before, after         the panel's own columns, around those of the fields
 *   text(schema, value)   the text of a value that only the extension can read (a reference); undefined: the usual one
 *   edit(descriptor)      the last word on a cell's editor (@studio/table `edit`): widgets, a picker of its own
 *
 * Rows are keyed by `id` and drawn again when their record changes; `rowKey` and `rowVersion` override that. What a panel
 * shows beside the record (the live row, the selected one) belongs in `rowClass` and `rowSelected`, asked on every setRows.
 */
import { followHeld } from './held.js';
import { holdOf } from './playback.js';
import { createTable } from './table.js';
import { optionLabel, schemaEditor } from './schema-form.js';
import { deref } from './schema-registry.js';
import { fieldEdit, formOf, parametersOf, valueEdit } from './schemas.js';
import { columnShape, orderFields, valueText } from './record-columns.js';

/** One column per declared field of a record. */
function fieldColumns(ctx, { keyOf, form, fields = [], hide = [], cells = {}, text = () => undefined, edit = (e) => e }) {
  const now = form();
  const props = now?.schema?.properties ?? {};
  // An empty value takes the field out of the record.
  const save = (r, prop, value) => ctx.kv.write(keyOf(r), { [prop]: value === undefined ? null : value }, { merge: true });
  return orderFields(props, fields)
    .filter((prop) => !hide.includes(prop))
    .map((prop) => {
      const s = deref(props[prop], now.root);
      return {
        id: prop,
        title: s.titleKey ? now.t(s.titleKey) : prop,
        ...columnShape(prop, s),
        value: (r) => (s.type === 'array' ? (r[prop]?.length ?? 0) : (text(s, r[prop]) ?? r[prop])),
        cell: (r) => text(s, r[prop]) ?? valueText(s, r[prop], (v) => optionLabel(s, v, now.t)),
        edit: (r) => {
          const e = fieldEdit(form(), r, prop, (value) => save(r, prop, value));
          return e && edit(e);
        },
        ...cells[prop],
      };
    });
}

/**
 * One column per live parameter declared beside the record (`dmx/group/*\/master`), a number as a knob with its value:
 * turned in the cell, typed by a double-click on the value. A cell is built once per row, so a re-render never drops a
 * drag; `sync(rows)` feeds the live values of the rows shown. One that is held has the mark of it in its corner.
 */
function parameterColumns(ctx, { keyOf, cells = {} }) {
  const form = parametersOf(keyOf({ id: 1 }));
  const title = (name, p) => (p.titleKey ? form.t(p.titleKey) : name);
  // A unit that the head of the column already says is left out of its cells (BPM).
  const inCell = (name, p) => (p['x-ui']?.unit?.toLowerCase() === title(name, p).toLowerCase() ? { ...p, 'x-ui': { ...p['x-ui'], unit: '' } } : p);
  const props = Object.fromEntries(Object.entries(form?.schema.properties ?? {}).map(([name, p]) => [name, inCell(name, p)]));
  const controls = new Map(); // key → its control
  const at = (r, name) => `${keyOf(r)}/${name}`;
  const valueOf = (r, name) => ctx.kv.get(at(r, name)) ?? props[name].default;
  const write = (key, v) => ctx.kv.write(key, v, { latest: true });
  return {
    columns: Object.entries(props).map(([name, p]) => ({
      id: name,
      title: title(name, p),
      width: 'minmax(84px, .3fr)',
      value: (r) => valueOf(r, name),
      version: () => 0,
      cell: (r) => {
        const key = at(r, name);
        const control = schemaEditor(name, p, valueOf(r, name), { knob: true, t: form.t, idPrefix: `${ctx.instanceId}-${key.replaceAll('/', '-')}`, onChange: (_name, v) => write(key, v) });
        controls.set(key, { ...control, r, name });
        if (holdOf(p)) control.el.append(followHeld(ctx).badge(() => [key]).el);
        return control.el;
      },
      edit: (r) => valueEdit(at(r, name), valueOf(r, name), (v) => write(at(r, name), v)),
      ...cells[name],
    })),
    sync(rows) {
      const shown = new Set(rows.map(keyOf));
      for (const [key, { r, name, set }] of controls) {
        if (shown.has(keyOf(r))) set(valueOf(r, name));
        else controls.delete(key);
      }
    },
  };
}

export function recordTable(ctx, { keyOf, form = () => formOf(keyOf({ id: 1 })), fields, hide, cells, before = [], after = [], text, edit, ...options }) {
  const parameters = parameterColumns(ctx, { keyOf, cells });
  const table = createTable({
    rowKey: (r) => String(r.id),
    rowVersion: (r) => JSON.stringify(r),
    state: ctx.state,
    ...options,
    columns: [...before, ...fieldColumns(ctx, { keyOf, form, fields, hide, cells, text, edit }), ...after, ...parameters.columns],
  });
  return {
    el: table.el,
    table,
    setRows(rows) {
      table.setRows(rows);
      parameters.sync(rows);
    },
  };
}
