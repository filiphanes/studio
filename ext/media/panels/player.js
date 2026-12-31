/**
 * Player panel: every media channel below the other, each with its transport, trim and settings (channel-row.js). What they play is
 * chosen in the Library and in the Rundown. One of them is selected (a click on its name or beside its controls): the Library knows
 * which (`ctx.selection.note`), so a file goes there first, and the keys act on it.
 *
 * The panel is deliberately independent of OGraf: it writes the channels' parameters (`media/<channel>/<param>`), which the
 * backend applies for every station, and runs its commands. The playhead is derived from the `live` record's playback origin
 * and the hub clock; whether (and which) sources consume a channel is not its concern.
 */
export const icon = 'play'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { idFrom } from '@studio/keyexpr';
import { TIMELINE_CSS } from '@studio/media-timeline';
import { schemaFor } from '@studio/schemas';
import { byOrderThenName } from '@studio/util';
import { createChannelRow } from '../channel-row.js';

const CSS = `
.md-list { flex:1; min-height:0; overflow-y:auto; }
.md-ch { padding:3px 6px 4px; border-bottom:1px solid var(--border); border-left:2px solid transparent; display:flex; flex-direction:column; gap:3px; }
.md-ch.sel:not(:only-child) { border-left-color:var(--accent); background:var(--panel); }
.md-ch [hidden] { display:none; }
.md-head, .md-bar { display:flex; align-items:center; gap:2px; min-width:0; }
.md-head { height:20px; }
.md-bar { flex-wrap:wrap; }
/* A channel for pictures has few buttons: they stand beside the title. */
.md-ch.pictures { flex-direction:row; align-items:center; }
.pictures .md-head { flex:1; }
.md-bar .sc-btn { flex:none; width:24px; height:22px; padding:0; justify-content:center; }
.md-name { flex:none; max-width:40%; padding:0 4px; border:0; border-radius:0; background:none; color:var(--text-dim); font:600 12px var(--sans); cursor:pointer;
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.md-name:hover { background:var(--panel-2); }
.md-ch.on-air .md-name { color:var(--text); }
.md-rename { flex:none; width:140px; }
.md-title { flex:1 1 60px; min-width:0; font-size:12px; color:var(--text-dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.md-time { flex:none; min-width:14ch; text-align:right; margin:0 4px; font:11.5px var(--mono); color:var(--text-faint); font-variant-numeric:tabular-nums; }
.md-time.none { visibility:hidden; }
.md-now { display:inline-block; color:var(--text); font-weight:600; }
.md-tools { flex:none; display:flex; align-items:center; gap:2px; }
.md-bar .md-more { margin-left:auto; }
.md-vol { width:64px; margin:0 4px; accent-color:var(--accent); }
.md-bar .md-speed { width:44px; }
`;

export function mount(el, ctx) {
  const { t } = ctx;
  const { h } = ctx.ui;
  const channelKinds = schemaFor('channel/media/player')?.schema?.properties?.kind?.enum ?? [];
  ctx.ui.injectCss('media-timeline', TIMELINE_CSS);
  ctx.ui.injectCss('media-player', CSS);

  const rows = new Map(); // channel id → its row
  let channels = []; // [{ id, name, kind, order }], in order
  let selected = ctx.state.get().channel ?? null;
  let made = null; // a channel added here whose record is not back yet: it is selected already
  let ready = false;
  let frame = 0;
  const list = h('div', { class: 'md-list' });
  el.append(h('div', { class: 'sc-view' }, list));

  const message = (err) => t('error', { error: err.message });
  const kindLabel = (kind) => t(`kind.${kind}`);

  // ── which one is selected ──
  function select(id) {
    selected = id;
    ctx.state.set({ channel: id });
    ctx.selection.note({ kind: 'media.player', channel: id });
    for (const [of, row] of rows) row.select(of === id);
  }
  // The backend executes the commands; this panel only says for which channel: the one whose controls have the focus, else the selected one.
  ctx.commands.context(() => {
    const channel = document.activeElement?.closest?.('.md-ch')?.dataset.channel ?? selected;
    return channel ? { channel } : undefined;
  });

  // ── the channels: one KV record channel/media/<id> each; the backend brings them up or down ──
  function addChannel(kind) {
    const id = idFrom(t('newChannel'), channels.map((c) => c.id), { max: 40, fallback: 'channel', numericPrefix: 'layer' });
    const order = channels.reduce((m, c) => Math.max(m, Number.isInteger(c.order) ? c.order + 1 : 0), channels.length);
    ctx.kv.write(`channel/media/${id}`, { name: `${kindLabel(kind)} ${channels.length + 1}`, kind, order }, { message }).then((done) => done === null && (made = null)); // refused
    made = id;
    select(id);
  }
  const menuOf = (id) => [
    { icon: 'edit', label: t('channel.rename'), onClick: () => rows.get(id)?.rename() },
    { group: t('channel.kind') },
    ...channelKinds.map((kind) => ({ icon: 'dot', label: kindLabel(kind), active: channels.find((c) => c.id === id)?.kind === kind, onClick: () => ctx.kv.write(`channel/media/${id}`, { kind }, { merge: true, message }) })),
    '-',
    { icon: 'trash', label: t('channel.remove'), confirm: true, onClick: () => ctx.kv.write(`channel/media/${id}`, undefined, { message }) },
  ];
  ctx.header.addSpacer();
  ctx.header.addMenu({ icon: 'plus', title: t('channel.add'), items: () => channelKinds.map((kind) => ({ icon: 'plus', label: kindLabel(kind), onClick: () => addChannel(kind) })) });

  function render() {
    if (!ready) return; // they arrive one at a time: a saved channel that is missing yet is no reason to take another
    channels = [...records]
      .map(([id, rec]) => ({ id, name: rec?.name || id, kind: channelKinds.includes(rec?.kind) ? rec.kind : 'any', order: rec?.order }))
      .sort(byOrderThenName);
    const ids = new Set(channels.map((c) => c.id));
    const keep = ctx.ui.keepMenu();
    for (const [id, row] of rows) {
      if (ids.has(id)) continue;
      row.el.remove();
      rows.delete(id);
    }
    if (!channels.length) list.replaceChildren(ctx.ui.Empty(t('noChannel')));
    else list.querySelector(':scope > .sc-empty')?.remove();
    channels.forEach((c, i) => {
      if (!rows.has(c.id)) rows.set(c.id, createChannelRow(ctx, c.id, { onSelect: select, menu: () => menuOf(c.id) }));
      const row = rows.get(c.id);
      row.update(lives.get(c.id), c);
      if (list.children[i] !== row.el) list.insertBefore(row.el, list.children[i] ?? null); // one in its place keeps its drag and focus
      row.select(c.id === selected);
    });
    keep();
    if (ids.has(made)) made = null;
    if (!ids.has(selected) && selected !== made) select(channels[0]?.id ?? null);
    sync();
  }

  // ── the playheads: a frame each while one moves and the panel is in view ──
  function tick() {
    frame = 0;
    if (!el.getClientRects().length) return; // in a tab behind: `visible` goes on
    for (const row of rows.values()) row.draw();
    sync();
  }
  function sync() {
    if (!frame && [...rows.values()].some((row) => row.runs())) frame = requestAnimationFrame(tick);
  }
  const visible = new IntersectionObserver(([entry]) => entry.isIntersecting && sync());
  visible.observe(list);

  const lives = ctx.kv.map('media/*/live', (id) => {
    const channel = channels.find((c) => c.id === id);
    if (!channel) return;
    rows.get(id)?.update(lives.get(id), channel);
    sync();
  });
  const records = ctx.kv.map('channel/media/*', render);
  Promise.all([records.ready, lives.ready]).then(() => {
    ready = true;
    render();
    if (selected) select(selected);
  });

  ctx.addDisposer(() => {
    cancelAnimationFrame(frame);
    frame = -1; // no further one
    visible.disconnect();
  });
}
