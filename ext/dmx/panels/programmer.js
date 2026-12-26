/**
 * Programmer: the command line in the header and one value bar per channel type of the selected fixtures, a gap between families:
 * the Inspector's field rows and bars, so it drags, types and steps like every other form.
 *
 * The selection is the layout's (`dmx.fixture` with `ids`, picked in Fixtures, Groups or by the command line), and
 * the empty command line names it, with the parts when it takes only some of a fixture (“6.1–9”). A row aggregates the
 * channel type over the fixture's subfixtures (an LED bar shows Red, Green, Blue, not 18×3 slots) and writes every
 * selected fixture that has it; of a fixture selected in part only these parts. A programmed row is highlighted and
 * shows its value; the others are grey and follow the engine's output (the local mirror) of the first selected fixture
 * that has the channel; entering the value they show programs it. Values are fast parameters
 * `dmx/programmer/<fixture>/<sub>/<channelType>` (`kv.set`), always 0…1: a button in the header goes through how they show,
 * 0–100 %, 0–255 or 0–1 (lib/levels.js; the command line stays in percent). A double-click on a row, or
 * Delete on its bar, releases it, its menu also the whole selection; Clear in the header empties the programmer.
 */
export const icon = 'faders'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { fieldRow, paramSlider } from '@studio/schema-form';
import { useShow } from '../lib/store.js';
import { LEVEL_RANGES, levelField, levelRange } from '../lib/levels.js';
import { get, list, progKey } from '../lib/model.js';
import { commandLine, dmxSelection, injectStyles, playback, programmerWriter } from '../lib/ui.js';

const CSS = `
.dmx-range { width:44px; padding:0; justify-content:center; } /* as wide for each of its labels: it stays under the pointer */
.dmx-pg .sc-field-label { cursor:default; user-select:none; -webkit-user-select:none; }
.dmx-pg .sc-sec + .sc-sec { margin-top:6px; border-top:1px solid var(--border); }
.dmx-pg .sc-field:not(.on) :is(.sc-field-label b, .sf-slider-val) { color:var(--text-faint); }
.dmx-pg .sc-field.on .sf-slider-fill { background:color-mix(in srgb, var(--accent) 45%, var(--bg-deep)); }
.dmx-pg .sc-field.on .sf-slider:is(:hover, .dragging) .sf-slider-fill { background:color-mix(in srgb, var(--accent) 58%, var(--bg-deep)); }
`;

/**
 * The row of a level (0…1) as a bar in `range` (lib/levels.js). `show(v, { exact })` may come as often as it changes: a
 * value somebody set is written out, one that only follows the output (`exact: false`) is rounded.
 */
function levelBar(ctx, { range, fine, label, onChange, ...opts }) {
  let exact = true;
  let drawn = null; // the `exact` the text was last drawn with
  let last = null; // the value last shown; null after a change by hand
  const bar = paramSlider({ ...levelField(range, { fine, exact: () => (drawn = exact) }), ...opts, onChange: (v) => ((last = null), onChange(v)) });
  return {
    row: fieldRow('', {}, { el: bar.el, id: bar.input.id }, { t: ctx.t, label }).el,
    show(v, { exact: written }) {
      if (v == null || (v === last && drawn === written)) return;
      last = v;
      exact = written;
      bar.set(v);
    },
  };
}

export function mount(el, ctx) {
  const { h, Section } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx, { frames: true });
  const model = show.model;
  const sel = dmxSelection(ctx, show);
  const pb = playback(ctx, show);
  const program = programmerWriter(ctx);
  const cmd = commandLine(ctx, show, sel);

  let range = levelRange(ctx.state.get().range);

  // ── header: command line · value range · clear the programmer ──
  ctx.header.add(cmd.el);
  const rangeBtn = ctx.header.addButton({
    onClick: () => {
      range = LEVEL_RANGES[(LEVEL_RANGES.findIndex((r) => r.value === range) + 1) % LEVEL_RANGES.length].value;
      ctx.state.set({ range });
      showRange();
      render();
    },
  });
  rangeBtn.el.classList.add('dmx-range');
  const showRange = () => {
    const { label, title } = LEVEL_RANGES.find((r) => r.value === range);
    rangeBtn.setLabel(label);
    rangeBtn.setTitle(`${t('programmer.range')} ${title}`);
  };
  showRange();
  const clearBtn = ctx.header.addButton({ icon: 'stop', label: t('programmer.clear'), title: t('programmer.clearTitle'), onClick: () => pb.release() });

  const body = h('div', { class: 'sc-scroll sc-inspector dmx-pg' });
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), cmd.msg, body));

  /** rows: [{ ct, pairs: [{ fixture, sub, ch }], bar, on }] */
  let rowModels = [];
  let structureKey = '';

  const targets = () => sel.fixtures().filter((id) => model.rec.fixture.has(id));
  const programmed = (r) => r.pairs.find((p) => model.live.programmer.has(`${p.fixture}/${p.sub}/${r.ct}`));
  // All of them, also what the model does not hold: a value entered a moment ago may still be on its way here.
  const releaseRows = (rs) => program(rs.flatMap((r) => r.pairs.map((p) => [progKey(p.fixture, p.sub, r.ct), null])));
  const rowMenu = (r) => [
    { icon: 'stop', label: t('programmer.releaseRow'), disabled: !programmed(r), onClick: () => releaseRows([r]) },
    { icon: 'stop', label: t('programmer.release'), disabled: !rowModels.some(programmed), onClick: () => releaseRows(rowModels) },
  ];

  function build() {
    const ids = targets();
    const primary = ids[0];
    const fixtures = ids.map((id) => get(model, 'fixture', id));
    const key = JSON.stringify([range, ids, sel.parts(), fixtures.map((f) => f.fixtureType), [...model.rec['channel-type']].map(([id, c]) => [id, c.name, c.family]), list(model, 'family').map((f) => f.name)]);
    if (key === structureKey) return;
    structureKey = key;
    rowModels = [];
    body.replaceChildren();
    if (primary == null) return;
    // One row per channel type, in the order the primary fixture's type lists them; its pairs span every target.
    const order = [];
    for (const ch of sel.channels(primary)) if (!order.includes(ch.channelType)) order.push(ch.channelType);
    for (const id of ids.slice(1)) for (const ch of sel.channels(id)) if (!order.includes(ch.channelType)) order.push(ch.channelType);
    const families = new Map();
    for (const ct of order) {
      const type = model.rec['channel-type'].get(ct);
      const pairs = [];
      for (const id of ids) for (const ch of sel.channels(id)) if (ch.channelType === ct) pairs.push({ fixture: id, sub: ch.subId ?? 0, ch });
      const name = type?.name ?? `#${ct}`;
      const fine = pairs.some((p) => p.ch.res === '16bit');
      const r = { ct, pairs, on: false };
      r.bar = levelBar(ctx, {
        id: `dmx-${ctx.instanceId}-pg-${ct}`,
        label: name,
        range,
        fine,
        onReset: () => releaseRows([r]),
        confirm: true, // entering the output's value programs it
        onChange: (v) => program(r.pairs.map((p) => [progKey(p.fixture, p.sub, ct), v])),
      });
      const nm = r.bar.row.querySelector('.sc-field-label');
      nm.title = t('programmer.rowHint');
      nm.addEventListener('dblclick', () => releaseRows([r]));
      ctx.ui.contextMenu(r.bar.row, () => rowMenu(r));
      rowModels.push(r);
      const fam = type?.family ?? 0;
      if (!families.has(fam)) families.set(fam, []);
      families.get(fam).push(r.bar.row);
    }
    for (const [fam, rows] of families) body.append(Section({ role: 'group', 'aria-label': model.rec.family.get(fam)?.name ?? t('programmer.other') }, ...rows));
  }

  /** What a row stands at: its programmed value, else the engine's output of its first slot. */
  function levelOf(r, output) {
    const p = programmed(r);
    if (p) return model.live.programmer.get(`${p.fixture}/${p.sub}/${r.ct}`);
    const { fixture, ch } = r.pairs[0];
    const f = model.rec.fixture.get(fixture);
    const at = f ? f.address - 1 + (ch.dmxChannel - 1) : -1;
    const wire = at >= 0 && at < 512 ? output(f.universe) : null;
    if (!wire) return null;
    const v = ch.res === '16bit' && at < 511 ? (wire[at] * 256 + wire[at + 1]) / 65535 : wire[at] / 255;
    return ch.invert ? 1 - v : v;
  }
  function paint() {
    let universe;
    let wire; // the mirror has one buffer: a universe is read before the next one is asked for
    const output = (u) => (u === universe ? wire : (wire = show.wire((universe = u))));
    for (const r of rowModels) {
      const on = !!programmed(r);
      if (on !== r.on) r.bar.row.classList.toggle('on', (r.on = on));
      r.bar.show(levelOf(r, output), { exact: on });
    }
  }

  function update() {
    paint();
    clearBtn.setDisabled(!model.live.programmer.size);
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
