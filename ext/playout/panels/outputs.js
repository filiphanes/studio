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
import { defaultsFor } from '@studio/schema-registry';
import { schemaFor } from '@studio/schemas';
import { idFrom } from '@studio/keyexpr';
import { createTable } from '@studio/table';
import { playoutSelection } from '../selection.js';
import { fieldEdit } from '../fields.js';
import { CONSUMER_DRAFT, CONSUMER_TEMPLATES } from '../pipelines.js';
import { engineNotice } from '../engine-notice.js';

const OUTPUT_KEY = /^playout\/([^\/]+)\/output\/([^\/]+)(?:\/(on|status))?$/;
const OUTPUT_KINDS = ['srt', 'rtsp', 'rtmp', 'record', 'ndi', 'decklink', 'screen', 'custom'];

const CSS = `
.po { position:relative; }
.po-body { flex:1; min-height:0; display:flex; flex-direction:column; }
.po.offline .po-body { opacity:.65; }
.po-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.po-state { display:flex; flex-direction:column; justify-content:center; gap:1px; min-width:0; }
.po-state-line { display:flex; align-items:center; gap:5px; min-width:0; }
.po-state-text { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--text-dim); }
.po-state.error .po-state-text, .po-state.unavailable .po-state-text { color:var(--err-text); }
.po-kbps { flex:none; font:600 10px/1 var(--mono); color:var(--text-faint); font-variant-numeric:tabular-nums; white-space:nowrap; }
.po-error { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:10px/1.15 var(--mono); color:var(--err-text); }
.po-on { --h:24px; }
.po-on.holding::part(button) { color:var(--text); background:color-mix(in srgb, var(--err) calc(var(--hold, 0) * 100%), var(--header-2)); }
/* On air is the row's red bar and tint; the status light shows health only (ctx.ui.healthLevel). */
.po-tbl .sc-tbl-body > .sc-tbl-row { position:relative; }
.po-tbl .sc-tbl-body > .sc-tbl-row.is-live { background:color-mix(in srgb, var(--tally) 12%, var(--panel)); }
.po-tbl .sc-tbl-body > .sc-tbl-row.is-live::before { content:''; position:absolute; left:0; top:0; bottom:0; width:3px; z-index:1; pointer-events:none; background:var(--tally); }
`;

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

function stateLabel(t, state) {
  const key = `state.${state}`;
  const text = t(key);
  return text === key ? String(state) : text;
}

export function mount(container, ctx) {
  const { clearSelection, isSelected, selectOutput, selection } = playoutSelection(ctx); // the layout's selection
  const { h } = ctx.ui;
  const { t } = ctx;
  const saved = ctx.state.get() ?? {};
  let channel = typeof saved.channel === 'string' && saved.channel ? saved.channel : null;
  let backendOnline = ctx.backend.online;
  const channels = new Map(); // channel id → its record
  const outputs = new Map(); // output id → { record, on, status }
  const heldOff = new Set(); // output ids whose hold completed: swallow the click the release generates
  let watchOff = null;
  let channelsReady = false; // the channel watch's initial replay is complete

  const keyOf = (id) => `playout/${channel}/output/${id}`;
  const write = (key, value) => ctx.kv.write(key, value, { message: t('outputs.writeError') });
  const editField = (r, prop) => channel && fieldEdit(ctx, { key: keyOf(r.id), record: r.record, prop, message: t('outputs.writeError') });

  // ── engine banner: the backend, then the engine's own records (`ext/gst`, `gst/status`) ──
  const bannerText = h('span', {});
  const banner = ctx.ui.Banner({ class: 'po-banner', level: 'warn', hidden: true }, bannerText);
  function updateBanner() {
    const text = engineNotice(t, { online: backendOnline, ext: ctx.kv.get('ext/gst'), status: ctx.kv.get('gst/status') });
    bannerText.textContent = text;
    banner.hidden = !text;
  }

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
        cell: (r) => statusCell(r),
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
    actions: {
      width: '32px',
      title: '',
      version: (r) => r.id,
      cell: (r) => [
        {
          icon: 'trash',
          title: t('outputs.remove'),
          danger: true,
          hold: true,
          onClick: () => removeOutput(r.id),
        },
      ],
    },
  });

  const root = h('div', { class: 'po sc-view' }, h('style', {}, CSS), banner, h('div', { class: 'po-body' }, table.el));
  container.append(root);

  function statusCell(r) {
    const status = isObj(r.status) ? r.status : null;
    const state = typeof status?.state === 'string' ? status.state : r.on ? 'starting' : 'idle';
    const level = ctx.ui.healthLevel(state);
    const led = h('sc-led', { ...(level ? { state: level } : {}), ...(state === 'starting' || state === 'retry' ? { pulse: '' } : {}) });
    const line = h('div', { class: 'po-state-line' }, led, h('span', { class: 'po-state-text' }, stateLabel(t, state)));
    const kbps = Number(status?.kbps);
    if (Number.isFinite(kbps)) line.append(h('span', { class: 'po-kbps' }, t('outputs.kbps', { kbps: Math.round(kbps) })));
    // A screen output on an engine without a window server says so in the operator's language.
    const error = status?.code === 'window-server' ? t('outputs.screen.noWindowServer') : status?.error ? String(status.error) : '';
    const cell = h('div', { class: `po-state ${state}`, title: error || stateLabel(t, state) }, line);
    if (error) cell.append(h('div', { class: 'po-error', title: error }, error));
    return cell;
  }

  function rows() {
    return [...outputs.entries()]
      .filter(([, entry]) => isObj(entry.record))
      .sort(([a, ea], [b, eb]) => String(ea.record.name ?? a).localeCompare(String(eb.record.name ?? b)) || a.localeCompare(b))
      .map(([id, entry]) => ({ id, record: entry.record, on: entry.on === true, status: entry.status }));
  }
  let scheduled = false;
  function render() {
    scheduled = false;
    if (!channel) outputs.clear();
    table.setRows(rows());
    const empty = table.el.querySelector('.sc-tbl-empty-cell');
    if (empty) empty.textContent = channel ? t('outputs.empty') : t('layers.noChannels');
  }
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(render);
  };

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

  function nextId(name) {
    const taken = new Set(outputs.keys());
    const id = idFrom(name, taken, { max: 40, fallback: 'output' });
    return taken.has(id) ? null : id;
  }

  function defaultName(kind) {
    const label = t(`kind.${kind}`);
    const names = new Set([...outputs.values()].map((entry) => entry.record?.name).filter(Boolean));
    const nameOf = (n) => t('outputs.defaultName', { kind: label, n });
    let n = 1;
    while (names.has(nameOf(n))) n++;
    return nameOf(n);
  }

  /** The next free SRT port, so two listener defaults do not fight over the same socket. */
  function nextSrtPort() {
    const used = new Set();
    for (const { record } of outputs.values()) {
      const m = /^srt:\/\/[^/?#]*:(\d+)/i.exec(String(record?.url ?? ''));
      if (m) used.add(Number(m[1]));
    }
    let port = 9100;
    while (used.has(port)) port++;
    return port;
  }

  function kindDefaults(kind, name = '', id = '') {
    if (kind === 'srt') return { url: `srt://0.0.0.0:${nextSrtPort()}`, mode: 'listener' };
    if (kind === 'rtsp') return { mode: 'serve' };
    if (kind === 'rtmp') return { url: 'rtmp://127.0.0.1/live' };
    // An NDI output publishes under a name; the output's own name is the starting point.
    if (kind === 'ndi') return { ndiName: name };
    // A recording writes one MPEG-TS file under the files folder; the Inspector edits the path.
    if (kind === 'record') return { file: `record-${id || 'output'}.ts` };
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
    const name = defaultName(kind);
    const id = nextId(name);
    if (!id) return void ctx.toast(t('outputs.duplicate'), 'warn');
    const key = keyOf(id);
    const hit = schemaFor(key);
    const base = hit ? (defaultsFor(hit.schema, hit.root) ?? {}) : { video: { bitrate: 6000, keyint: 50 }, audio: { bitrate: 128 } };
    const picked = channel;
    write(key, { ...base, name, kind, ...kindDefaults(kind, name, id) }).then(() => selectOutput(picked, id));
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
      ...OUTPUT_KINDS.map((kind) => ({ icon: 'plus', label: t(`kind.${kind}`), onClick: () => addOutput(kind) })),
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
  const channelList = () => [...channels.values()].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)));
  const channelsSettled = () => {
    const list = channelList();
    if (!channel && list.length) select(list[0].id);
    else if (channel && !channels.has(channel)) select(list[0]?.id ?? null);
    else render();
  };
  const offChannels = ctx.kv.watch('channel/playout/*', (key, value) => {
    const id = key.slice('channel/playout/'.length);
    if (value === undefined) channels.delete(id);
    else channels.set(id, { ...value, id });
    picker.setChannels(channelList(), { notify: false, keep: !channelsReady });
    // The initial replay has no order; wait for its end before choosing the first channel by order.
    if (channelsReady) channelsSettled();
  });
  offChannels.ready.then(() => {
    channelsReady = true;
    channelsSettled();
  });
  ctx.kv.watch('ext/gst', updateBanner);
  ctx.kv.watch('gst/status', updateBanner);
  const offSelection = selection.on(schedule);
  ctx.backend.onChange((up) => {
    backendOnline = up;
    root.classList.toggle('offline', !up);
    updateBanner();
  });

  if (channel) select(channel);
  else render();
  // The ctx releases the selected-channel watch; selection belongs to the Inspector, writable table cells edit in place.
  return () => {
    offSelection();
    watchOff?.();
  };
}
