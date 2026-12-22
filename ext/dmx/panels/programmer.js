/**
 * Programmer: the command line and one fader per channel type of the selected fixtures, grouped by family.
 *
 * The selection is the layout's (`dmx.fixture` with `ids`, picked in Fixtures, Groups or by the command line).
 * A row aggregates the channel type over the fixture's subfixtures (an LED bar shows Red, Green, Blue, not 18×3
 * slots) and writes every selected fixture that has it. A programmed row is highlighted and shows its value; the
 * others are grey and follow the engine's output (the local mirror). Values are fast parameters
 * `dmx/programmer/<fixture>/<sub>/<channelType>` (`kv.set`); a double-click (or the row's menu) releases one row,
 * the header releases the selection or clears the whole programmer.
 */
export const icon = 'faders'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { useShow } from '../lib/store.js';
import { channelsOf, get, list } from '../lib/model.js';
import { commandLine, dmxSelection, injectStyles, playback, progRelease, progSet } from '../lib/ui.js';

const CSS = `
.dmx-pg-fam { padding:5px 8px 2px; font:700 10px/1 var(--sans); letter-spacing:.1em; text-transform:uppercase; color:var(--text-faint); background:var(--panel); }
.dmx-pg-row { display:grid; grid-template-columns:minmax(70px, 34%) 1fr; align-items:center; min-height:34px; padding:0 6px 0 8px; border-bottom:1px solid rgba(255,255,255,.035); background:var(--panel); }
.dmx-pg-row .nm { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; color:var(--text-faint); cursor:default; user-select:none; -webkit-user-select:none; }
.dmx-pg-row .nm small { font:600 10px var(--mono); color:var(--text-faint); margin-left:4px; }
.dmx-pg-row sc-fader { --fader-color:var(--text-faint); height:34px; }
.dmx-pg-row.on { background:color-mix(in srgb, var(--accent) 10%, var(--panel)); }
.dmx-pg-row.on .nm { color:var(--text); }
.dmx-pg-row.on sc-fader { --fader-color:var(--accent); }
`;

export function mount(el, ctx) {
  const { h, Empty, Section } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx, { frames: true });
  const model = show.model;
  const sel = dmxSelection(ctx, show);
  const pb = playback(ctx, show);
  const cmd = commandLine(ctx, show, sel, { placeholder: t('cmd.placeholder') });

  // ── header: readout · spacer · release selection · clear the programmer ──
  const readout = ctx.header.addText('', { title: t('programmer.selection') });
  ctx.header.addSpacer();
  const releaseBtn = ctx.header.addButton({ icon: 'stop', label: t('programmer.release'), title: t('programmer.releaseTitle'), onClick: () => releaseRows(rowModels) });
  ctx.header.addButton({ icon: 'stop', label: t('programmer.clear'), title: t('programmer.clearTitle'), onClick: () => pb.release() });

  const body = h('div', { class: 'sc-scroll' });
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), cmd.el, body));

  /** rows: [{ ct, name, family, pairs: [{ fixture, sub, dmxChannel }], fader, row }] */
  let rowModels = [];
  let structureKey = '';

  const targets = () => sel.fixtures().filter((id) => model.rec.fixture.has(id));
  const programmed = (r) => r.pairs.find((p) => model.live.programmer.has(`${p.fixture}/${p.sub}/${r.ct}`));
  const releaseRows = (rs) => {
    for (const r of rs) for (const p of r.pairs) if (model.live.programmer.has(`${p.fixture}/${p.sub}/${r.ct}`)) progRelease(ctx, p.fixture, p.sub, r.ct);
  };

  function build() {
    const ids = targets();
    const primary = ids[0];
    const fixtures = ids.map((id) => get(model, 'fixture', id));
    const key = JSON.stringify([ids, fixtures.map((f) => f.fixtureType), [...model.rec['channel-type']].map(([id, c]) => [id, c.name, c.family]), list(model, 'family').map((f) => f.name)]);
    if (key === structureKey) return;
    structureKey = key;
    rowModels = [];
    body.replaceChildren();
    if (primary == null) {
      body.append(Empty(t('programmer.none'), t('programmer.noneHint')));
      return;
    }
    // One row per channel type, in the order the primary fixture's type lists them; its pairs span every target.
    const order = [];
    for (const ch of channelsOf(model, primary)) if (!order.includes(ch.channelType)) order.push(ch.channelType);
    for (const id of ids.slice(1)) for (const ch of channelsOf(model, id)) if (!order.includes(ch.channelType)) order.push(ch.channelType);
    const families = new Map();
    for (const ct of order) {
      const type = model.rec['channel-type'].get(ct);
      const pairs = [];
      for (const id of ids) for (const ch of channelsOf(model, id)) if (ch.channelType === ct) pairs.push({ fixture: id, sub: ch.subId ?? 0, dmxChannel: ch.dmxChannel });
      const subs = channelsOf(model, primary).filter((ch) => ch.channelType === ct).length;
      const fader = h('sc-fader', { orientation: 'horizontal', format: 'pct', default: String(type?.defaultValue ?? 0) });
      const nm = h('span', { class: 'nm', title: t('programmer.rowHint') }, type?.name ?? `#${ct}`, subs > 1 ? h('small', {}, `×${subs}`) : null);
      const row = h('div', { class: 'dmx-pg-row' }, nm, fader);
      const r = { ct, pairs, fader, row };
      fader.addEventListener('input', (e) => {
        for (const p of r.pairs) progSet(ctx, p.fixture, p.sub, ct, e.detail.value);
      });
      nm.addEventListener('dblclick', () => releaseRows([r]));
      ctx.ui.contextMenu(row, () => [{ icon: 'stop', label: t('programmer.releaseRow'), onClick: () => releaseRows([r]) }]);
      rowModels.push(r);
      const fam = type?.family ?? 0;
      if (!families.has(fam)) families.set(fam, []);
      families.get(fam).push(row);
    }
    if (!rowModels.length) body.append(Empty(t('programmer.noChannels')));
    for (const [fam, rows] of families) body.append(Section({ title: model.rec.family.get(fam)?.name ?? t('programmer.other'), class: 'dmx-pg-sec' }, ...rows));
  }

  function update() {
    for (const r of rowModels) {
      const p = programmed(r);
      r.row.classList.toggle('on', !!p);
      if (p) r.fader.value = model.live.programmer.get(`${p.fixture}/${p.sub}/${r.ct}`);
    }
    const ids = targets();
    const f = ids.length ? get(model, 'fixture', ids[0]) : null;
    readout.set(!f ? '' : ids.length === 1 ? `${f.id} · ${f.name ?? ''}` : t('programmer.many', { n: ids.length, name: f.name ?? f.id }));
    releaseBtn.setDisabled(!ids.length);
  }

  // Grey rows follow the engine's output of the primary fixture's first slot.
  show.onFrame(() => {
    const ids = targets();
    const f = ids.length ? get(model, 'fixture', ids[0]) : null;
    if (!f) return;
    const wire = show.wire(f.universe);
    if (!wire) return;
    for (const r of rowModels) {
      if (r.row.classList.contains('on')) continue;
      const p = r.pairs.find((x) => x.fixture === f.id);
      const idx = p ? f.address - 1 + (p.dmxChannel - 1) : -1;
      if (idx >= 0 && idx < 512) r.fader.value = wire[idx] / 255;
    }
  });

  const render = () => {
    build();
    update();
  };
  show.on(render);
  sel.on(render);
  render();
}
