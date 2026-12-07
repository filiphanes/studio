/**
 * Playout Channels panel: the extension's mix outputs (`channel/playout/<c>`).
 *
 * A channel is an instance, not a view: its record carries the format, order and tally, and its layers,
 * outputs, master and processor live under `playout/<c>/`. This panel is the one place that adds and removes
 * channels; the other playout panels' pickers only choose among them. Rows follow the records and the
 * backend's read-only `playout/<c>/live` (the red bar is a channel with a layer on air). Clicking a row selects
 * the channel for the Inspector (../selection.js), whose schema form edits the whole record; double-clicking a
 * cell edits that writable field in place (name, format numbers, sample rate, audio channels, tally). The panel
 * keeps no mirror: the table renders what the watch delivers.
 */
export const icon = 'frame'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';
import { defaultsFor } from '@studio/schema-registry';
import { schemaFor } from '@studio/schemas';
import { idFrom } from '@studio/keyexpr';
import { createTable } from '@studio/table';
import { playoutSelection } from '../selection.js';
import { fieldEdit } from '../fields.js';

const CHANNEL_KEY = /^channel\/playout\/([^\/]+)$/;
const LIVE_KEY = /^playout\/([^\/]+)\/live$/;

/** The formats the add menu offers; every other field comes from the manifest's schema defaults. */
const PRESETS = [
  { icon: 'frame', label: '1920 × 1080', width: 1920, height: 1080 },
  { icon: 'frame', label: '1280 × 720', width: 1280, height: 720 },
  { icon: 'frame', label: '3840 × 2160', width: 3840, height: 2160 },
  { icon: 'framePortrait', label: '1080 × 1920', width: 1080, height: 1920 },
];

const CSS = `
.ch-body { flex:1; min-height:0; display:flex; flex-direction:column; }
.ch-tbl .sc-tbl-body > .sc-tbl-row { position:relative; }
.ch-tbl .sc-tbl-body > .sc-tbl-row.is-live { background:color-mix(in srgb, var(--tally) 12%, var(--panel)); }
.ch-tbl .sc-tbl-body > .sc-tbl-row.is-live::before { content:''; position:absolute; left:0; top:0; bottom:0; width:3px; z-index:1; pointer-events:none; background:var(--tally); }
.ch-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ch-num { font:600 11px/1.2 var(--mono); color:var(--text); font-variant-numeric:tabular-nums; }
.ch-tally { font:600 10.5px/1.2 var(--mono); color:var(--text-faint); }
.ch-tally.on { color:var(--text); }
.ch-layers { font:600 11px/1.2 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; }
.ch-layers.is-live { color:var(--tally); }
`;

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

export function mount(container, ctx) {
  const { clearSelection, isSelected, selectChannel, selection } = playoutSelection(ctx); // the layout's selection
  const { h } = ctx.ui;
  const { t } = ctx;
  const records = new Map(); // channel id → record
  const lives = new Map(); // channel id → playout/<c>/live
  const write = (key, value) => ctx.kv.write(key, value, { message: t('channel.writeError') });
  const editField = (r, prop) => fieldEdit(ctx, { key: `channel/playout/${r.id}`, record: r.record, prop, message: t('channel.writeError') });

  // ── table ──
  const table = createTable({
    className: 'ch-tbl',
    label: t('panels.channels'),
    empty: t('channel.empty'),
    rowKey: (r) => r.id,
    rowVersion: (r) => r.id,
    rowSelected: (r) => isSelected(selection.get(), 'channel', r.id, null),
    onRowClick: (r) => {
      if (!isSelected(selection.get(), 'channel', r.id, null)) selectChannel(r.id);
    },
    rowClass: (r) => (Array.isArray(r.live?.onAir) && r.live.onAir.length ? 'is-live' : ''),
    state: ctx.state,
    store: 'channelCols',
    columns: [
      {
        id: 'name',
        title: t('schemas.name'),
        width: 'minmax(120px, 1.2fr)',
        sortable: true,
        value: (r) => String(r.record?.name ?? r.id),
        cell: (r) => h('span', { class: 'ch-name', 'data-channel-name': r.id, title: `${r.record?.name ?? r.id} · ${r.id}` }, String(r.record?.name ?? r.id)),
        version: (r) => r.record?.name ?? '',
        edit: (r) => editField(r, 'name'),
      },
      {
        id: 'width',
        title: t('schemas.width'),
        width: '58px',
        align: 'right',
        sortable: true,
        value: (r) => (Number.isFinite(r.record?.width) ? r.record.width : null),
        cell: (r) => numberCell(r, 'width', 'data-channel-width', 'px'),
        version: (r) => r.record?.width ?? null,
        edit: (r) => editField(r, 'width'),
      },
      {
        id: 'height',
        title: t('schemas.height'),
        width: '58px',
        align: 'right',
        sortable: true,
        value: (r) => (Number.isFinite(r.record?.height) ? r.record.height : null),
        cell: (r) => numberCell(r, 'height', 'data-channel-height', 'px'),
        version: (r) => r.record?.height ?? null,
        edit: (r) => editField(r, 'height'),
      },
      {
        id: 'frameRate',
        title: t('schemas.frameRate'),
        width: '58px',
        align: 'right',
        sortable: true,
        value: (r) => (Number.isFinite(r.record?.frameRate) ? r.record.frameRate : null),
        cell: (r) => numberCell(r, 'frameRate', 'data-channel-frame-rate', 'fps'),
        version: (r) => r.record?.frameRate ?? null,
        edit: (r) => editField(r, 'frameRate'),
      },
      {
        id: 'sampleRate',
        title: t('schemas.channel.sampleRate'),
        width: '82px',
        align: 'right',
        sortable: true,
        value: (r) => (Number.isFinite(r.record?.sampleRate) ? r.record.sampleRate : null),
        cell: (r) => numberCell(r, 'sampleRate', 'data-channel-sample-rate', 'Hz'),
        version: (r) => r.record?.sampleRate ?? null,
        edit: (r) => editField(r, 'sampleRate'),
      },
      {
        id: 'audioChannels',
        title: t('schemas.channel.audioChannels'),
        width: '64px',
        align: 'right',
        sortable: true,
        value: (r) => (Number.isFinite(r.record?.audioChannels) ? r.record.audioChannels : null),
        cell: (r) => numberCell(r, 'audioChannels', 'data-channel-audio-channels', 'ch'),
        version: (r) => r.record?.audioChannels ?? null,
        edit: (r) => editField(r, 'audioChannels'),
      },
      {
        id: 'tally',
        title: t('schemas.channel.tally'),
        width: '64px',
        sortable: true,
        value: (r) => r.record?.tally === true,
        cell: (r) => h('span', { class: `ch-tally${r.record?.tally === true ? ' on' : ''}`, title: t('schemas.channel.tally.description') }, r.record?.tally === true ? t('layers.on') : '—'),
        version: (r) => r.record?.tally === true,
        edit: (r) => editField(r, 'tally'),
      },
      {
        id: 'layers',
        title: t('schemas.channelLive.layers'),
        width: '70px',
        align: 'right',
        sortable: true,
        value: (r) => (Array.isArray(r.live?.layers) ? r.live.layers.length : 0),
        cell: (r) => layersCell(r),
        version: (r) => JSON.stringify([r.live?.layers ?? null, r.live?.onAir ?? null]),
      },
    ],
    actions: {
      width: '32px',
      title: '',
      version: (r) => r.id,
      cell: (r) => [
        {
          icon: 'trash',
          title: t('channel.remove'),
          danger: true,
          hold: true,
          onClick: () => removeChannel(r.id),
        },
      ],
    },
  });

  const root = h('div', { class: 'ch sc-view' }, h('style', {}, CSS), h('div', { class: 'ch-body' }, table.el));
  container.append(root);

  /** One numeric field of the record; the unit lives in the header and the title, never in a combined cell. */
  function numberCell(r, prop, attr, unit) {
    const value = r.record?.[prop];
    if (!Number.isFinite(value)) return h('span', { class: 'ch-num', [attr]: r.id }, '—');
    return h('span', { class: 'ch-num', [attr]: r.id, title: `${value} ${unit}` }, String(value));
  }

  function layersCell(r) {
    const list = Array.isArray(r.live?.layers) ? r.live.layers : [];
    const onAir = Array.isArray(r.live?.onAir) ? r.live.onAir : [];
    const title = list.length
      ? `${t('schemas.channelLive.layers')}: ${list.join(', ')}${onAir.length ? ` · ${t('schemas.channelLive.onAir')}: ${onAir.join(', ')}` : ''}`
      : t('schemas.channelLive.layers');
    return h('span', { class: `ch-layers${onAir.length ? ' is-live' : ''}`, title }, list.length ? String(list.length) : '—');
  }

  /** The rows the table renders: records sorted by `order`, then name. The live record may lag. */
  function rows() {
    return [...records.entries()]
      .filter(([, rec]) => isObj(rec))
      .sort(([a, ra], [b, rb]) => {
        const order = (Number(ra.order) || 0) - (Number(rb.order) || 0);
        return order || String(ra.name ?? a).localeCompare(String(rb.name ?? b)) || a.localeCompare(b);
      })
      .map(([id, rec]) => ({ id, record: rec, live: lives.get(id) }));
  }
  let scheduled = false;
  function render() {
    scheduled = false;
    table.setRows(rows());
  }
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(render);
  };

  function onKey(key, value) {
    const m = CHANNEL_KEY.exec(key);
    if (!m) return;
    const id = m[1];
    if (value === undefined) {
      records.delete(id);
      lives.delete(id);
      if (isSelected(selection.get(), 'channel', id, null)) clearSelection();
    } else records.set(id, value);
    schedule();
  }

  function onLive(key, value) {
    const m = LIVE_KEY.exec(key);
    if (!m) return;
    const id = m[1];
    if (value === undefined) lives.delete(id);
    else lives.set(id, value);
    schedule();
  }

  const nextOrder = () => [...records.values()].reduce((max, rec) => Math.max(max, Number.isInteger(rec?.order) ? rec.order + 1 : 0), 0);

  function defaultName() {
    const names = new Set([...records.values()].map((rec) => rec?.name).filter((name) => typeof name === 'string' && name));
    let n = 1;
    while (names.has(t('channel.defaultName', { n }))) n++;
    return t('channel.defaultName', { n });
  }

  /** A channel at one of the common formats; the rest of the record is the manifest's defaults. */
  function addChannel(preset) {
    const name = defaultName();
    const id = idFrom(name, new Set(records.keys()), { max: 40, fallback: 'channel' });
    const key = `channel/playout/${id}`;
    const hit = schemaFor(key);
    const base = hit
      ? (defaultsFor(hit.schema, hit.root) ?? {})
      : { order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: false };
    write(key, { ...base, name, order: nextOrder(), ...preset }).then(() => selectChannel(id));
  }

  function removeChannel(id) {
    ctx.kv.write(`channel/playout/${id}`, undefined, { message: t('channel.deleteError') });
  }

  // ── header: utilities last (a channel list is global, so there is no channel picker) ──
  ctx.header.addSpacer();
  ctx.header.addMenu({
    icon: 'plus',
    title: t('channel.add'),
    items: () => [{ group: t('channel.add') }, ...PRESETS.map((p) => ({ icon: p.icon, label: p.label, onClick: () => addChannel({ width: p.width, height: p.height }) }))],
  });

  ctx.kv.watch('channel/playout/*', onKey);
  ctx.kv.watch('playout/*/live', onLive);
  const offSelection = selection.on(schedule);
  render();
  // The ctx releases the watches; selection belongs to the Inspector, writable table cells edit in place.
  return () => offSelection();
}
