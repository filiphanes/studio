/**
 * Playout Inputs panel: every shared live source (`playout/input/<i>`).
 *
 * Inputs are global, not per channel: a source is opened once and every layer that names it reads the same
 * graph. The table follows the records and the backend's read-only `status` / `tally` keys; a row is added from
 * the header menu by kind and removed with a second click. Clicking a row selects the input for the Inspector
 * (../selection.js), which edits its schema form; double-clicking the name or kind cell edits that writable field
 * in place. The red row bar is program tally, the green one preview. The panel keeps no mirror: the table renders
 * what the watch delivers.
 */
export const icon = 'sources'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';
import { extensionOutputs } from '@studio/extensions';
import { createTable } from '@studio/table';
import { playoutSelection } from '../selection.js';
import { fieldEdit } from '../fields.js';
import { byOrder, engineBanner, kindLabel, inputStateLabel, numberedName, removeAction, requestRecord, statusCell } from '../common.js';
import { isObj } from '@studio/util';
import { schemaFor } from '@studio/schemas';
import { INPUT_KIND_UI, addableKinds } from '../kinds.js';

const INPUT_KEY = /^playout\/input\/([^\/]+)(?:\/(status|tally))?$/;

const CSS = `
.pi { position:relative; }
.pi-body { flex:1; min-height:0; display:flex; flex-direction:column; }
.pi.offline .pi-body { opacity:.65; }
.pi-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.pi-tally { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:600 10.5px/1.2 var(--mono); }
.pi-tally.pgm { color:var(--tally); }
.pi-tally.pvw { color:var(--ok); }
.pi-tally.none { color:var(--text-faint); }
`;

const listOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);

export function mount(container, ctx) {
  const { clearSelection, isSelected, selectInput, selection } = playoutSelection(ctx); // the layout's selection
  const { h } = ctx.ui;
  const { t } = ctx;
  const addKinds = addableKinds(schemaFor('playout/input/x')?.schema?.properties?.kind?.enum, INPUT_KIND_UI);
  const records = new Map(); // input id → { value } (the record; status and tally are separate maps)
  const statuses = new Map(); // input id → `playout/input/<i>/status`
  const tallies = new Map(); // input id → `playout/input/<i>/tally`
  const mediaChannels = ctx.kv.map('channel/media/*'); // media channel id → `channel/media/<id>` (the media input's link)

  const editField = (r, prop) => fieldEdit(ctx, { key: `playout/input/${r.id}`, record: r.record, prop, message: t('inputs.writeError') });

  const engine = engineBanner(ctx, 'pi-banner');

  // ── table ──
  const table = createTable({
    className: 'pi-tbl',
    label: t('panels.inputs'),
    empty: t('inputs.empty'),
    rowKey: (r) => r.id,
    rowVersion: (r) => r.id,
    rowSelected: (r) => isSelected(selection.get(), 'input', null, r.id),
    onRowClick: (r) => {
      if (!isSelected(selection.get(), 'input', null, r.id)) selectInput(r.id);
    },
    rowClass: (r) => {
      if (listOf(r.tally?.program).length) return 'is-live';
      return listOf(r.tally?.preview).length ? 'is-next' : '';
    },
    state: ctx.state,
    store: 'inputCols',
    hidden: ['tally'], // the row's red and green say it; the column adds in which channels
    columns: [
      {
        id: 'name',
        title: t('schemas.name'),
        width: 'minmax(120px, 1.2fr)',
        sortable: true,
        value: (r) => r.record?.name ?? r.id,
        cell: (r) =>
          h(
            'span',
            { class: 'pi-name', 'data-input-name': r.id, title: `${r.record?.name ?? r.id} · ${r.id}` },
            String(r.record?.name ?? r.id),
          ),
        version: (r) => r.record?.name ?? '',
        edit: (r) => editField(r, 'name'),
      },
      {
        id: 'kind',
        title: t('schemas.kind'),
        width: '92px',
        sortable: true,
        value: (r) => kindLabel(t, r.record),
        cell: (r) => kindLabel(t, r.record),
        version: (r) => kindLabel(t, r.record),
        edit: (r) => editField(r, 'kind'),
      },
      {
        id: 'status',
        title: t('schemas.state'),
        width: 'minmax(108px, .9fr)',
        sortable: true,
        value: (r) => r.status?.state ?? 'idle',
        cell: (r) => inputStatus(r.status),
        version: (r) => JSON.stringify(r.status ?? null),
      },
      {
        id: 'tally',
        title: t('schemas.input.tally'),
        width: 'minmax(92px, .8fr)',
        sortable: false,
        value: (r) => [...listOf(r.tally?.program), ...listOf(r.tally?.preview)].join(' '),
        cell: (r) => tallyCell(r.tally),
        version: (r) => JSON.stringify(r.tally ?? null),
      },
    ],
    actions: removeAction(t('inputs.remove'), removeInput),
  });

  const root = h('div', { class: 'pi sc-view' }, h('style', {}, CSS), engine.el, h('div', { class: 'pi-body' }, table.el));
  container.append(root);

  function inputStatus(status) {
    const state = isObj(status) && typeof status.state === 'string' ? status.state : 'idle';
    return statusCell(ctx, { state, label: inputStateLabel(t, state), error: isObj(status) && status.error ? String(status.error) : '', pulse: state === 'connecting' });
  }

  function tallyCell(tally) {
    const program = listOf(tally?.program);
    const preview = listOf(tally?.preview);
    if (program.length) return h('span', { class: 'pi-tally pgm', title: `${t('switcher.program')}: ${program.join(', ')}` }, `${t('switcher.pgm')} ${program.join(', ')}`);
    if (preview.length) return h('span', { class: 'pi-tally pvw', title: `${t('switcher.preview')}: ${preview.join(', ')}` }, `${t('switcher.pvw')} ${preview.join(', ')}`);
    return h('span', { class: 'pi-tally none', title: t('schemas.input.tally.description') }, '—');
  }

  /** The rows the table renders: records sorted by `order`, then name. Status and tally may lag a record. */
  function rows() {
    return [...records.entries()]
      .filter(([, entry]) => isObj(entry.value))
      .sort(([a, ea], [b, eb]) => byOrder([a, ea.value], [b, eb.value]))
      .map(([id, entry]) => ({ id, record: entry.value, status: statuses.get(id), tally: tallies.get(id) }));
  }
  function render() {
    table.setRows(rows());
  }
  const schedule = ctx.ui.rafThrottle(render);

  function onKey(key, value) {
    const m = INPUT_KEY.exec(key);
    if (!m) return;
    const id = m[1];
    const prop = m[2] ?? null;
    if (!prop) {
      if (value === undefined) {
        records.delete(id);
        statuses.delete(id);
        tallies.delete(id);
        if (isSelected(selection.get(), 'input', null, id)) clearSelection();
      } else records.set(id, { value });
    } else if (prop === 'status') {
      if (value === undefined) statuses.delete(id);
      else statuses.set(id, value);
    } else if (prop === 'tally') {
      if (value === undefined) tallies.delete(id);
      else tallies.set(id, value);
    }
    schedule();
  }

  const values = () => [...records.values()].map((entry) => entry.value);

  /** Ask the backend to make an input (it picks the id, order, defaults and kind-specific fields) and select it. */
  function createInput(fields) {
    const undoTitle = fields.undoTitle ?? (fields.name ? `${t('schemas.input')} ${fields.name}` : undefined);
    requestRecord(ctx, 'playout/@create', { type: 'input', ...fields, ...(undoTitle ? { undoTitle } : {}) }, t('inputs.writeError')).then((res) => {
      if (res?.id) selectInput(res.id);
    });
  }

  function addInput(kind) {
    const name = numberedName(values(), (n) => t('inputs.defaultName', { kind: t(`kind.${kind}`), n }));
    createInput({ kind, name });
  }

  const outputLabel = (o) => (o.detail ? `${o.title} · ${o.detail}` : o.title);

  /** An input that follows a media channel: the channel's file, playhead, pause and loop (a still holds at EOS). */
  function addMediaInput(channel) {
    const base = String(mediaChannels.get(channel)?.name || channel);
    createInput({ kind: 'media', channel, undoTitle: `${t('schemas.input')} ${base}` });
  }

  /** The media channels the Add menu offers: the input follows the selected channel's live record. */
  function mediaItems() {
    const list = [...mediaChannels.entries()].sort(byOrder);
    return [
      { group: t('inputs.fromMedia') },
      ...(list.length
        ? list.map(([id, rec]) => ({ icon: 'media', label: String(rec?.name || id), title: `media/${id}/live`, onClick: () => addMediaInput(id) }))
        : [{ label: t('inputs.noMediaChannels'), disabled: true }]),
    ];
  }

  /** An input that opens an extension's output page (an OGraf renderer, a multiview page, …) in the engine browser. */
  function addPageInput(output) {
    createInput({
      kind: 'page',
      name: outputLabel(output).slice(0, 80),
      output: { url: output.url, extension: output.extension, channel: output.channel ?? null },
    });
  }

  /** The output pages of the other enabled extensions, grouped by extension (playout's own view pages would loop). */
  function outputItems() {
    const groups = new Map();
    for (const o of extensionOutputs()) {
      if (o.extension === 'playout') continue;
      if (!groups.has(o.group)) groups.set(o.group, []);
      groups.get(o.group).push(o);
    }
    if (!groups.size) return [];
    return [
      { group: t('inputs.fromOutput') },
      ...[...groups].flatMap(([group, list]) => [
        { group },
        ...list.map((o) => ({ icon: 'web', label: outputLabel(o), title: o.url, onClick: () => addPageInput(o) })),
      ]),
    ];
  }

  function removeInput(id) {
    const name = records.get(id)?.value?.name ?? id;
    requestRecord(ctx, 'playout/@remove', { type: 'input', id, undoTitle: `${t('schemas.input')} ${name}` }, t('inputs.deleteError'));
  }

  // ── header: utilities last (an input is global, so there is no channel picker) ──
  ctx.header.addSpacer();
  ctx.header.addMenu({
    icon: 'plus',
    title: t('inputs.add'),
    items: () => [
      { group: t('inputs.add') },
      ...addKinds.map(({ kind, icon }) => ({ icon, label: t(`kind.${kind}`), ...engine.runtimeMark('input', kind), onClick: () => addInput(kind) })),
      ...mediaItems(),
      ...outputItems(),
    ],
  });

  // Watches: every input record and its read-only records.
  ctx.kv.watch('playout/input/**', onKey);
  const offSelection = selection.on(schedule);
  ctx.backend.onChange((up) => root.classList.toggle('offline', !up));

  render();
  // The ctx releases the watches; selection belongs to the Inspector, writable table cells edit in place.
  return () => offSelection();
}
