/**
 * Playout Channels panel: the extension's mix outputs (`channel/playout/<c>`).
 *
 * A channel is an instance, not a view: its record carries the format, order and tally, and its layers,
 * outputs, master and processor live under `playout/<c>/`. This panel is the one place that adds and removes
 * channels; the other playout panels' pickers only choose among them. The table is the shared one of records
 * (@studio/record-table): a column per field, edited in place; the red bar is a channel with a layer on air (the
 * backend's read-only `playout/<c>/live`). Clicking a row selects the channel for the Inspector (../selection.js).
 */
export const icon = 'frame'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';
import { recordTable } from '@studio/record-table';
import { playoutSelection } from '../selection.js';
import { byOrder, freeId, nextOrder, numberedName, recordDefaults, removeAction } from '../common.js';
import { isObj } from '@studio/util';

const CHANNEL_KEY = /^channel\/playout\/([^\/]+)$/;
const LIVE_KEY = /^playout\/([^\/]+)\/live$/;

/** The formats the add menu offers; every other field comes from the manifest's schema defaults. */
const PRESETS = [
  { icon: 'frame', label: '1920 × 1080', width: 1920, height: 1080 },
  { icon: 'frame', label: '1280 × 720', width: 1280, height: 720 },
  { icon: 'frame', label: '3840 × 2160', width: 3840, height: 2160 },
  { icon: 'framePortrait', label: '1080 × 1920', width: 1080, height: 1920 },
];

export function mount(container, ctx) {
  const { clearSelection, isSelected, selectChannel, selection } = playoutSelection(ctx); // the layout's selection
  const { t } = ctx;
  const records = new Map(); // channel id → record
  const onAir = new Set(); // the channels with a layer on air
  const write = (key, value) => ctx.kv.write(key, value, { message: t('channel.writeError') });

  // ── table ──
  const table = recordTable(ctx, {
    keyOf: (r) => `channel/playout/${r.id}`,
    fields: ['name', 'width', 'height', 'frameRate', 'sampleRate', 'audioChannels', 'background', 'tally', 'order'],
    hide: ['multiview', 'overlay'], // only a multiview has them
    hidden: ['background', 'order'],
    cells: { name: { cellTitle: (r) => `${r.name} · ${r.id}` } },
    className: 'ch-tbl',
    label: t('panels.channels'),
    empty: t('channel.empty'),
    rowSelected: (r) => isSelected(selection.get(), 'channel', r.id, null),
    onRowClick: (r) => {
      if (!isSelected(selection.get(), 'channel', r.id, null)) selectChannel(r.id);
    },
    rowClass: (r) => (onAir.has(r.id) ? 'is-live' : ''),
    store: 'channelCols',
    actions: removeAction(t('channel.remove'), removeChannel),
  });
  container.append(ctx.ui.h('div', { class: 'sc-view' }, table.el));

  /** By `order`, then name. */
  function render() {
    const rows = [...records].filter(([, rec]) => isObj(rec)).sort(byOrder);
    table.setRows(rows.map(([id, rec]) => ({ ...rec, id })));
  }
  const schedule = ctx.ui.rafThrottle(render);

  function onKey(key, value) {
    const m = CHANNEL_KEY.exec(key);
    if (!m) return;
    const id = m[1];
    if (value === undefined) {
      records.delete(id);
      if (isSelected(selection.get(), 'channel', id, null)) clearSelection();
    } else records.set(id, value);
    schedule();
  }

  function onLive(key, value) {
    const id = LIVE_KEY.exec(key)?.[1];
    if (!id) return;
    if (value?.onAir?.length) onAir.add(id);
    else onAir.delete(id);
    schedule();
  }

  /** A channel at one of the common formats; the rest of the record is the manifest's defaults. */
  function addChannel(preset) {
    const name = numberedName(records.values(), (n) => t('channel.defaultName', { n }));
    const id = freeId(name, records.keys(), 'channel');
    if (!id) return void ctx.toast(t('channel.writeError'), 'warn');
    const key = `channel/playout/${id}`;
    const base = recordDefaults(key, { order: 0, width: 1920, height: 1080, frameRate: 60, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: false });
    write(key, { ...base, name, order: nextOrder(records.values()), ...preset }).then((ok) => ok && selectChannel(id));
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
