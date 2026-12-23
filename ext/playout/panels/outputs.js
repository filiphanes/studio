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
import { CONSUMER_DRAFT, CONSUMER_TEMPLATES } from '../pipelines.js';
import { engineBanner, freeId, freeSrtPort, numberedName, recordDefaults, removeAction, stateLabel, statusCell } from '../common.js';
import { isObj } from '@studio/util';

const OUTPUT_KEY = /^playout\/([^\/]+)\/output\/([^\/]+)(?:\/(on|status))?$/;
const OUTPUT_KINDS = ['srt', 'rtsp', 'rtmp', 'record', 'ndi', 'decklink', 'screen', 'custom'];

const CSS = `
.po { position:relative; }
.po-body { flex:1; min-height:0; display:flex; flex-direction:column; }
.po.offline .po-body { opacity:.65; }
.po-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.po-kbps { flex:none; font:600 10px/1 var(--mono); color:var(--text-faint); font-variant-numeric:tabular-nums; white-space:nowrap; }
.po-on { --h:24px; }
.po-on.holding::part(button) { color:var(--text); background:color-mix(in srgb, var(--err) calc(var(--hold, 0) * 100%), var(--header-2)); }
`;


export function mount(container, ctx) {
  const { clearSelection, isSelected, selectOutput, selection } = playoutSelection(ctx); // the layout's selection
  const { h } = ctx.ui;
  const { t } = ctx;
  const saved = ctx.state.get() ?? {};
  let channel = typeof saved.channel === 'string' && saved.channel ? saved.channel : null;
  const outputs = new Map(); // output id → { record, on, status }
  const heldOff = new Set(); // output ids whose hold completed: swallow the click the release generates
  let watchOff = null;

  const keyOf = (id) => `playout/${channel}/output/${id}`;
  const write = (key, value) => ctx.kv.write(key, value, { message: t('outputs.writeError') });
  const editField = (r, prop) => channel && fieldEdit(ctx, { key: keyOf(r.id), record: r.record, prop, message: t('outputs.writeError') });

  const engine = engineBanner(ctx, 'po-banner');

  /** An on/off toggle whose off direction is held: a press turns on, a 550 ms hold turns off. */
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
    let suppressClick = false;
    // Only an output that is on can be stopped by a hold. With the holdable off while off, a plain press
    // (mouse or keyboard) keeps its native activation and turns the output on.
    if (on) {
      ctx.ui.holdable(toggle, {
        onConfirm: () => {
          suppressClick = true;
          heldOff.add(id);
          toggle.checked = false;
          write(`${keyOf(id)}/on`, false);
        },
      });
    } else {
      // A new gesture starts from the off state: the release of an earlier hold, if its row re-rendered
      // under the pointer, must not block this one.
      const clear = () => heldOff.delete(id);
      toggle.addEventListener('pointerdown', clear, { capture: true });
      toggle.addEventListener('keydown', clear, { capture: true });
    }
    // The shadow button flips itself on click. Block that for every press while on: only the hold above
    // may stop an output, and the click that follows a completed hold must not turn it back on.
    toggle.addEventListener(
      'click',
      (e) => {
        if (heldOff.delete(id)) {
          e.preventDefault();
          e.stopPropagation();
        } else if (suppressClick) {
          suppressClick = false;
          e.preventDefault();
          e.stopPropagation();
        } else if (toggle.checked) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { capture: true },
    );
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
        value: (r) => t(`kind.${r.record?.kind}`),
        cell: (r) => t(`kind.${r.record?.kind}`),
        version: (r) => r.record?.kind ?? '',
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
        heldOff.delete(id);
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

  function kindDefaults(kind, name = '', id = '') {
    if (kind === 'srt') return { url: `srt://0.0.0.0:${freeSrtPort(records().map((rec) => rec?.url), 9100)}`, mode: 'listener' };
    if (kind === 'rtsp') return { mode: 'serve' };
    if (kind === 'rtmp') return { url: 'rtmp://127.0.0.1/live' };
    // An NDI output publishes under a name; the output's own name is the starting point.
    if (kind === 'ndi') return { ndiName: name };
    // A recording writes one MPEG-TS file under the files folder, in the shared library (every agent lists and serves
    // `shared/`, and `config/files` can have them pull it); the Inspector edits the path.
    if (kind === 'record') return { file: `shared/recordings/${id || 'output'}.ts` };
    // A screen output is a full-screen window on the hub's primary display until the Inspector picks one.
    if (kind === 'screen') return { screenMode: 'fullscreen' };
    // A custom output starts as a valid, quiet video-only chain with the required entry element; the
    // operator replaces it with their own pipeline (the draft lives in ../pipelines.js).
    if (kind === 'custom') {
      return { stream: 'video', pipeline: CONSUMER_TEMPLATES.custom({ pipeline: CONSUMER_DRAFT }).pipeline };
    }
    return {};
  }

  function addOutput(kind) {
    if (!channel) return void ctx.toast(t('outputs.noChannel'), 'warn');
    const name = numberedName(records(), (n) => t('outputs.defaultName', { kind: t(`kind.${kind}`), n }));
    const id = freeId(name, outputs.keys(), 'output');
    if (!id) return void ctx.toast(t('outputs.duplicate'), 'warn');
    const key = keyOf(id);
    const base = recordDefaults(key, { video: { bitrate: 6000, keyint: 50 }, audio: { bitrate: 128 } });
    const picked = channel;
    write(key, { ...base, name, kind, ...kindDefaults(kind, name, id) }).then((ok) => ok && selectOutput(picked, id));
  }

  /**
   * Removing an output removes its whole life: the record, its `on` key and its read-only `status` key (a deletion is
   * allowed; the backend would drop the last two itself, but the panel should not leave them for a race to show).
   */
  function removeOutput(id) {
    const key = keyOf(id);
    ctx.kv.write(key, undefined, { message: t('outputs.deleteError') });
    ctx.kv.write(`${key}/on`, undefined, { message: t('outputs.deleteError') });
    ctx.kv.write(`${key}/status`, undefined, { message: t('outputs.deleteError') });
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
      ...OUTPUT_KINDS.map((kind) => ({ icon: 'plus', label: t(`kind.${kind}`), ...engine.runtimeMark('output', kind), onClick: () => addOutput(kind) })),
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
