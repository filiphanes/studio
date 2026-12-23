/**
 * Programmer: the command line and one value bar per channel type of the selected fixtures, grouped by family: the
 * Inspector's field rows and bars (lib/bars.js), so it drags, types and steps like every other form.
 *
 * The selection is the layout's (`dmx.fixture` with `ids`, picked in Fixtures, Groups or by the command line).
 * A row aggregates the channel type over the fixture's subfixtures (an LED bar shows Red, Green, Blue, not 18×3
 * slots) and writes every selected fixture that has it. A programmed row is highlighted and shows its value; the
 * others are grey and follow the engine's output (the local mirror); entering the value they show programs it. Values
 * are fast parameters `dmx/programmer/<fixture>/<sub>/<channelType>` (`kv.set`), always 0…1: the header chooses
 * whether they show as 0–100 %, 0–255 or 0–1 (lib/levels.js; the command line stays in percent). A double-click on
 * the name (or the row's menu) releases one row, the header releases the selection or clears the whole programmer.
 */
export const icon = 'faders'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { segmented } from '@studio/schema-form';
import { useShow } from '../lib/store.js';
import { levelBar } from '../lib/bars.js';
import { LEVEL_RANGES, levelRange } from '../lib/levels.js';
import { channelsOf, get, list, progKey } from '../lib/model.js';
import { commandLine, dmxSelection, injectStyles, playback, programmerWriter } from '../lib/ui.js';

const CSS = `
.dmx-pg .sc-field-label { cursor:default; user-select:none; -webkit-user-select:none; }
.dmx-pg .sc-field-label small { font:600 10px var(--mono); color:var(--text-faint); }
.dmx-pg .sc-field:not(.on) :is(.sc-field-label b, .sf-slider-val) { color:var(--text-faint); }
.dmx-pg .sc-field.on .sf-slider-fill { background:color-mix(in srgb, var(--accent) 45%, var(--bg-deep)); }
.dmx-pg .sc-field.on .sf-slider:is(:hover, .dragging) .sf-slider-fill { background:color-mix(in srgb, var(--accent) 58%, var(--bg-deep)); }
`;

export function mount(el, ctx) {
  const { h, Empty, Section } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx, { frames: true });
  const model = show.model;
  const sel = dmxSelection(ctx, show);
  const pb = playback(ctx, show);
  const program = programmerWriter(ctx);
  const cmd = commandLine(ctx, show, sel, { placeholder: t('cmd.placeholder') });

  let range = levelRange(ctx.state.get().range);

  // ── header: readout · value range · spacer · release selection · clear the programmer ──
  const readout = ctx.header.addText('', { title: t('programmer.selection') });
  ctx.header.add(
    segmented({
      options: LEVEL_RANGES.map((r) => ({ ...r, title: `${t('programmer.range')} ${r.title}` })),
      value: range,
      label: t('programmer.range'),
      onChange: (v) => {
        range = levelRange(v);
        ctx.state.set({ range });
        render();
      },
    }).el,
  );
  ctx.header.addSpacer();
  const releaseBtn = ctx.header.addButton({ icon: 'stop', label: t('programmer.release'), title: t('programmer.releaseTitle'), onClick: () => releaseRows(rowModels) });
  ctx.header.addButton({ icon: 'stop', label: t('programmer.clear'), title: t('programmer.clearTitle'), onClick: () => pb.release() });

  const body = h('div', { class: 'sc-scroll sc-inspector dmx-pg' });
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), cmd.el, body));

  /** rows: [{ ct, pairs: [{ fixture, sub, ch }], bar, on }] */
  let rowModels = [];
  let structureKey = '';

  const targets = () => sel.fixtures().filter((id) => model.rec.fixture.has(id));
  const programmed = (r) => r.pairs.find((p) => model.live.programmer.has(`${p.fixture}/${p.sub}/${r.ct}`));
  const releaseRows = (rs) => {
    const keys = rs.flatMap((r) => r.pairs.map((p) => progKey(p.fixture, p.sub, r.ct)));
    program(keys.filter((k) => model.live.programmer.has(k)).map((k) => [k, null]));
  };

  function build() {
    const ids = targets();
    const primary = ids[0];
    const fixtures = ids.map((id) => get(model, 'fixture', id));
    const key = JSON.stringify([range, ids, fixtures.map((f) => f.fixtureType), [...model.rec['channel-type']].map(([id, c]) => [id, c.name, c.family]), list(model, 'family').map((f) => f.name)]);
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
      for (const id of ids) for (const ch of channelsOf(model, id)) if (ch.channelType === ct) pairs.push({ fixture: id, sub: ch.subId ?? 0, ch });
      const subs = channelsOf(model, primary).filter((ch) => ch.channelType === ct).length;
      const name = type?.name ?? `#${ct}`;
      const fine = pairs.some((p) => p.ch.res === '16bit');
      const r = { ct, pairs, on: false };
      r.bar = levelBar(ctx, {
        id: `dmx-${ctx.instanceId}-pg-${ct}`,
        label: name,
        range,
        fine,
        defaultValue: type?.defaultValue ?? 0,
        confirm: true, // entering the output's value programs it
        onChange: (v) => program(r.pairs.map((p) => [progKey(p.fixture, p.sub, ct), v])),
      });
      const nm = r.bar.row.querySelector('.sc-field-label');
      nm.title = t('programmer.rowHint');
      if (subs > 1) nm.append(h('small', {}, `×${subs}`));
      nm.addEventListener('dblclick', () => releaseRows([r]));
      ctx.ui.contextMenu(r.bar.row, () => [{ icon: 'stop', label: t('programmer.releaseRow'), onClick: () => releaseRows([r]) }]);
      rowModels.push(r);
      const fam = type?.family ?? 0;
      if (!families.has(fam)) families.set(fam, []);
      families.get(fam).push(r.bar.row);
    }
    if (!rowModels.length) body.append(Empty(t('programmer.noChannels')));
    for (const [fam, rows] of families) body.append(Section({ title: model.rec.family.get(fam)?.name ?? t('programmer.other'), class: 'dmx-pg-sec' }, ...rows));
  }

  /** What a row stands at: its programmed value, else the engine's output of the primary fixture's first slot. */
  function levelOf(r, f, wire) {
    const p = programmed(r);
    if (p) return model.live.programmer.get(`${p.fixture}/${p.sub}/${r.ct}`);
    const ch = r.pairs.find((x) => x.fixture === f?.id)?.ch;
    const at = ch ? f.address - 1 + (ch.dmxChannel - 1) : -1;
    if (!wire || at < 0 || at > 511) return null;
    const v = ch.res === '16bit' && at < 511 ? (wire[at] * 256 + wire[at + 1]) / 65535 : wire[at] / 255;
    return ch.invert ? 1 - v : v;
  }
  function paint() {
    const f = get(model, 'fixture', targets()[0]);
    const wire = f ? show.wire(f.universe) : null;
    for (const r of rowModels) {
      const on = !!programmed(r);
      if (on !== r.on) r.bar.row.classList.toggle('on', (r.on = on));
      r.bar.show(levelOf(r, f, wire), { exact: on });
    }
  }

  function update() {
    paint();
    const ids = targets();
    const f = ids.length ? get(model, 'fixture', ids[0]) : null;
    readout.set(!f ? '' : ids.length === 1 ? `${f.id} · ${f.name ?? ''}` : t('programmer.many', { n: ids.length, name: f.name ?? f.id }));
    releaseBtn.setDisabled(!ids.length);
  }

  show.onFrame(paint);

  const render = () => {
    build();
    update();
  };
  show.on(render);
  sel.on(render);
  render();
}
