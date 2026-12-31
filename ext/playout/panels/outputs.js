/**
 * Playout Outputs panel: the streams of one channel (`playout/<c>/output/<o>`).
 *
 * An output runs only while its `on` key is true; turning it on is a plain press and turning it off is held,
 * because stopping a stream is destructive. The row follows the record, the read-only `status` key (state, kbps
 * and the error text a failed graph reports) and the toggle writes the `on` key. Clicking a row selects the output for
 * the Inspector (../selection.js), which edits the whole output record; double-clicking the name or kind cell
 * edits that writable field in place. The channel is per panel (`ctx.state`), chosen in the header, and outputs
 * never write another channel's keys.
 */
export const icon = 'upload'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';
import { createTable } from '@studio/table';
import { playoutSelection } from '../selection.js';
import { fieldEdit } from '../fields.js';
import { engineBanner, kindLabel, numberedName, removeAction, requestRecord, stateLabel, statusCell } from '../common.js';
import { isObj } from '@studio/util';
import { schemaFor } from '@studio/schemas';
import { OUTPUT_KIND_UI, addableKinds } from '../kinds.js';

const OUTPUT_KEY = /^playout\/([^\/]+)\/output\/([^\/]+)(?:\/(on|status))?$/;

const CSS = `
.po { position:relative; }
.po-body { flex:1; min-height:0; display:flex; flex-direction:column; }
.po.offline .po-body { opacity:.65; }
.po-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.po-kbps { flex:none; font:600 10px/1 var(--mono); color:var(--text-faint); font-variant-numeric:tabular-nums; white-space:nowrap; }
.po-on { --h:24px; }
.po-on.confirming::part(button) { color:#fff; background:var(--err); }
`;


export function mount(container, ctx) {
  const { clearSelection, isSelected, selectOutput, selection } = playoutSelection(ctx); // the layout's selection
  const { h } = ctx.ui;
  const { t } = ctx;
  const addKinds = addableKinds(schemaFor('playout/main/output/x')?.schema?.properties?.kind?.enum, OUTPUT_KIND_UI);
  const saved = ctx.state.get() ?? {};
  let channel = typeof saved.channel === 'string' && saved.channel ? saved.channel : null;
  const outputs = new Map(); // output id → { record, on, status }
  let watchOff = null;

  const keyOf = (id) => `playout/${channel}/output/${id}`;
  const write = (key, value) => ctx.kv.write(key, value, { message: t('outputs.writeError') });
  const editField = (r, prop) => channel && fieldEdit(ctx, { key: keyOf(r.id), record: r.record, prop, message: t('outputs.writeError') });

  const engine = engineBanner(ctx, 'po-banner');

  /** An on/off toggle that turns on at once and off at a second click. */
  function outputToggle(id, on) {
    const toggle = h(
      'sc-toggle',
      {
        class: 'po-on',
        'data-output-on': id,
        'data-output-state': on ? 'on' : 'off',
        title: on ? t('outputs.onTitle') : t('outputs.offTitle'),
        'aria-label': `${t('outputs.on')} · ${id}`,
      },
      t('outputs.on'),
    );
    toggle.checked = on;
    if (on) ctx.ui.confirmable(toggle, { onConfirm: () => write(`${keyOf(id)}/on`, false) });
    toggle.addEventListener('change', () => {
      if (toggle.checked) write(`${keyOf(id)}/on`, true);
    });
    return toggle;
  }

  // ── table ──
  const table = createTable({
    className: 'po-tbl',
    label: t('panels.outputs'),
    empty: t('outputs.empty'),
    rowKey: (r) => r.id,
    rowVersion: (r) => r.id,
    rowSelected: (r) => isSelected(selection.get(), 'output', channel, r.id),
    onRowClick: (r) => {
      if (!isSelected(selection.get(), 'output', channel, r.id)) selectOutput(channel, r.id);
    },
    rowClass: (r) => (r.status?.state === 'live' ? 'is-live' : ''),
    state: ctx.state,
    store: 'outputCols',
    columns: [
      {
        id: 'name',
        title: t('schemas.name'),
        width: 'minmax(120px, 1.2fr)',
        sortable: true,
        value: (r) => r.record?.name ?? r.id,
        cell: (r) => h('span', { class: 'po-name', title: `${r.record?.name ?? r.id} · ${r.id}` }, String(r.record?.name ?? r.id)),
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
        width: 'minmax(150px, 1.2fr)',
        sortable: true,
        value: (r) => r.status?.state ?? (r.on ? 'starting' : 'idle'),
        cell: (r) => outputStatus(r),
        version: (r) => JSON.stringify(r.status ?? null),
      },
      {
        id: 'on',
        title: t('schemas.output.on'),
        width: '76px',
        align: 'center',
        cell: (r) => outputToggle(r.id, r.on),
        version: (r) => (r.on ? '1' : '0'),
      },
    ],
    actions: removeAction(t('outputs.remove'), removeOutput),
  });

  const root = h('div', { class: 'po sc-view' }, h('style', {}, CSS), engine.el, h('div', { class: 'po-body' }, table.el));
  container.append(root);

  function outputStatus(r) {
    const status = isObj(r.status) ? r.status : null;
    const state = typeof status?.state === 'string' ? status.state : r.on ? 'starting' : 'idle';
    const kbps = Number(status?.kbps);
    return statusCell(ctx, {
      state,
      label: stateLabel(t, state),
      // A screen output on an engine without a window server says so in the operator's language.
      error: status?.code === 'window-server' ? t('outputs.screen.noWindowServer') : status?.error ? String(status.error) : '',
      pulse: state === 'starting' || state === 'retry',
      extra: Number.isFinite(kbps) ? h('span', { class: 'po-kbps' }, t('outputs.kbps', { kbps: Math.round(kbps) })) : null,
    });
  }

  function rows() {
    return [...outputs.entries()]
      .filter(([, entry]) => isObj(entry.record))
      .sort(([a, ea], [b, eb]) => String(ea.record.name ?? a).localeCompare(String(eb.record.name ?? b)) || a.localeCompare(b))
      .map(([id, entry]) => ({ id, record: entry.record, on: entry.on === true, status: entry.status }));
  }
  function render() {
    if (!channel) outputs.clear();
    table.setRows(rows());
    const empty = table.el.querySelector('.sc-tbl-empty-cell');
    if (empty) empty.textContent = channel ? t('outputs.empty') : t('layers.noChannels');
  }
  const schedule = ctx.ui.rafThrottle(render);

  function onKey(key, value) {
    const m = OUTPUT_KEY.exec(key);
    if (!m || m[1] !== channel) return;
    const id = m[2];
    const prop = m[3] ?? null;
    let entry = outputs.get(id);
    if (!entry) outputs.set(id, (entry = { record: null, on: false, status: null }));
    if (!prop) {
      if (value === undefined) {
        outputs.delete(id);
        if (isSelected(selection.get(), 'output', channel, id)) clearSelection();
      } else entry.record = value;
    } else if (prop === 'on') {
      entry.on = value === true;
    } else if (prop === 'status') {
      entry.status = value ?? null;
    }
    schedule();
  }

  const records = () => [...outputs.values()].map((entry) => entry.record);

  function addOutput(kind) {
    if (!channel) return;
    const name = numberedName(records(), (n) => t('outputs.defaultName', { kind: t(`kind.${kind}`), n }));
    const picked = channel;
    requestRecord(ctx, 'playout/@create', { type: 'output', channel: picked, kind, name, undoTitle: `${t('schemas.output')} ${name}` }, t('outputs.writeError')).then((res) => {
      if (res?.id) selectOutput(picked, res.id);
    });
  }

  /** Removing an output removes its record; the backend drops its `on` key and the derive step removes its status. */
  function removeOutput(id) {
    if (!channel) return;
    const name = outputs.get(id)?.record?.name ?? id;
    requestRecord(ctx, 'playout/@remove', { type: 'output', channel, id, undoTitle: `${t('schemas.output')} ${name}` }, t('outputs.deleteError'));
  }

  // ── header: channel first, utilities (add) last ──
  const picker = ctx.ui.channelPicker(ctx, {
    ext: 'playout',
    value: channel,
    onChange: (id) => select(id),
    title: t('outputs.channel'),
  });
  ctx.header.addSpacer();
  const addButton = ctx.header.addMenu({
    icon: 'plus',
    title: t('outputs.add'),
    items: () => [
      { group: t('outputs.add') },
      ...addKinds.map(({ kind, icon }) => ({ icon, label: t(`kind.${kind}`), ...engine.runtimeMark('output', kind), onClick: () => addOutput(kind) })),
    ],
  });
  addButton.setDisabled(!channel);

  function select(id) {
    watchOff?.();
    watchOff = null;
    channel = id ?? null;
    ctx.state.set({ channel });
    outputs.clear();
    picker.setValue(channel);
    addButton.setDisabled(!channel);
    render();
    if (channel) watchOff = ctx.kv.watch(`playout/${channel}/output/**`, onKey);
  }

  // Channel records feed the picker; a deletion selects the next channel by order.
  ctx.ui.followChannels(ctx, picker, { ext: 'playout', current: () => channel, onSelect: select, onSettle: render });
  const offSelection = selection.on(schedule);
  ctx.backend.onChange((up) => root.classList.toggle('offline', !up));

  if (channel) select(channel);
  else render();
  // The ctx releases the selected-channel watch; selection belongs to the Inspector, writable table cells edit in place.
  return () => {
    offSelection();
    watchOff?.();
  };
}
