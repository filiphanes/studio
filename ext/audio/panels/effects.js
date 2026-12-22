/**
 * Desk effects: the desk's effect units, and everything one of them has. Another model holds, because it takes the running
 * effect's sound and settings away. A graphic equaliser is drawn as one, wherever its bands are; the rest are forms over what
 * the desk says the model has (lib/unit.js), so this panel knows no effect.
 */
export const icon = 'grid'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { COPY_CSS, copyView } from '../lib/copy.js';
import { createMeter, createTakes } from '../lib/fader.js';
import { GEQ_CSS, graphicEq } from '../lib/geq.js';
import { INSERTED, METERING, OFF_DB, detailed, effectOf, effectsOf, stripLabel, stripsOf } from '../lib/model.js';
import { partOf } from '../lib/parts.js';
import { SPECTRUM_CSS, spectrumBehind } from '../lib/spectrum.js';
import { injectStripCss } from '../lib/strip.js';
import { deskMenu, deskSetup, followDesk, remembered, stripTitle, watchMeters } from '../lib/ui.js';
import { UNIT_CSS, nameOf, openUnit, unitForm } from '../lib/unit.js';

const EFFECTS_CSS = `
.we { flex:1; min-height:0; display:flex; flex-direction:column; gap:1px; background:var(--border); }
.we-slots { flex:none; display:grid; grid-template-columns:repeat(auto-fill, minmax(118px, 1fr)); gap:1px; max-height:40%; overflow:auto; }
.we-slot { display:grid; grid-template-columns:auto 1fr; gap:2px 6px; align-content:center; min-height:44px; padding:4px 6px; border:0; background:var(--panel); color:var(--text); text-align:left; cursor:pointer; touch-action:manipulation; }
.we-slot > * { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.we-slot b { font:700 12px/1.2 var(--mono); color:var(--text-dim); }
.we-slot span { font:600 12px/1.2 var(--sans); }
.we-slot small { grid-column:2; min-height:11px; font:10px/1.1 var(--sans); color:var(--text-dim); }
.we-slot .wf-meter { grid-column:1 / -1; height:3px; }
.we-slot.on { background:var(--accent-fill); }
.we-slot.on b, .we-slot.on small { color:inherit; }
.we-slot:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.we-main { flex:1; min-height:0; display:flex; }
.we-head { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:6px; }
.we-head select, .we-head .sc-btn { min-height:32px; }
.we-uses { display:contents; }
.we-levels { display:grid; grid-template-columns:auto minmax(0, 1fr) auto minmax(0, 1fr); align-items:center; gap:6px 8px; padding:0 6px 8px; font:700 10.5px/1 var(--sans); color:var(--text-dim); }
.we-levels > div { display:grid; gap:2px; }
.we-levels > .we-takes { grid-column:2 / -1; grid-template-columns:repeat(var(--n), minmax(0, 1fr)); gap:4px 8px; }
.we-takes > span { display:flex; align-items:center; gap:4px; white-space:nowrap; }
.we-takes .wf-takes { flex:1; width:auto; min-width:0; }
.we-levels > .sc-hint { grid-column:2 / -1; font-weight:400; }
`;
/** Two mono effects in one unit have a column each. */
const SIDES = ['a', 'b'];

export function mount(container, ctx) {
  const { h, Btn, Empty, Select, holdable, rafThrottle } = ctx.ui;
  const { t } = ctx;
  injectStripCss(ctx);
  ctx.ui.injectCss('audio-effects', UNIT_CSS + EFFECTS_CSS + GEQ_CSS + COPY_CSS + SPECTRUM_CSS);

  let sections = [];
  let wanted = null; // a model chosen and not loaded yet
  let slotsDrawn = '';
  let usesDrawn = '';
  let slotBars = new Map(); // unit → the bar of what comes out of it
  let levelsOf = () => null; // of the last frame

  const slots = h('div', { class: 'we-slots', role: 'group', 'aria-label': t('effects.units') });
  const model = Select({ options: [], title: t('param.model') });
  model.addEventListener('change', () => {
    wanted = model.value === unit.get('model') ? null : model.value;
    render();
  });
  const load = holdable(h('button', { type: 'button', class: 'sc-btn sc-btn-primary', 'data-load': '' }), {
    onConfirm: () => {
      if (wanted) unit.send('model', wanted);
      wanted = null;
      render();
    },
  });
  const uses = h('div', { class: 'we-uses' });
  const head = h('div', { class: 'we-head' }, model, load, h('span', { class: 'sc-grow' }), uses);
  // What goes in and comes out of the open unit, and what its dynamics take away, by the names the desk's driver has for them.
  const sides = { in: ['inL', 'inR'], out: ['outL', 'outR'] };
  const bars = Object.fromEntries(Object.entries(sides).flatMap(([way, words]) => words.map((word) => [word, createMeter(t(`effects.${way}.title`), { across: true })])));
  let takes = []; // the open unit's reductions, in the order of their names
  let takesDrawn = '[]';
  const takesTitle = h('span', { hidden: true }, t('effects.takes'));
  const takesRow = h('div', { class: 'we-takes', hidden: true });
  const takesHint = h('span', { class: 'sc-hint', hidden: true }, t('effects.takes.hint'));
  const levels = h('div', { class: 'we-levels' }, ...Object.entries(sides).flatMap(([way, words]) => [h('span', {}, t(`effects.${way}`)), h('div', {}, ...words.map((word) => bars[word].el))]), takesTitle, takesRow, takesHint);
  const grid = h('div', { class: 'wc-grid' });
  const loading = Empty(t('effects.loading'));
  const body = h('div', { class: 'wc-body' }, head, levels, loading, grid);
  const copying = copyView(ctx, {
    desk: () => desk,
    source: () => unit.source,
    targets: effectsOf,
    parts: ['effect'],
    many: 'copy.effects',
    nameOf: (leaf) => t(nameOf(t, leaf)) === `param.${leaf.split('/').at(-1)}` ? (unit.def?.[leaf]?.title ?? leaf.replace(/^par\//, '')) : t(nameOf(t, leaf)),
    onToggle(on) {
      body.hidden = on;
      copyButton.setActive(on);
    },
  });
  const none = Empty(t('effects.none'));
  const main = h('div', { class: 'we' }, slots, h('div', { class: 'we-main' }, body, copying.el));
  const desk = followDesk(ctx, () => render(), () => {
    unit.reset();
    copying.reset();
    follow();
  });
  const setup = deskSetup(ctx, () => desk, () => render());
  container.append(h('div', { class: 'wg sc-view' }, desk.el, main, none, setup.el));
  const unit = openUnit(ctx, desk, {
    onDef: () => build(),
    onChange: () => draw(),
    also: new RegExp(`^audio/(rack/\\d+/model$|\\w+/\\d+/(name$|insert/)|rta/)`),
  });
  const spectrum = spectrumBehind(ctx, desk, () => unit.writer);
  let places = {}; // where the open unit is heard: the strip of each side, and of a unit without sides ('')

  const copyButton = ctx.header.addButton({ icon: 'copy', title: t('effects.copy'), onClick: () => copying.toggle() });
  ctx.header.addSpacer();
  deskMenu(ctx, () => setup.edit());

  /** Effect unit → the strips that have it inserted: [[kind, n], …]. */
  function insertedIn() {
    const found = new Map();
    places = {};
    for (const [kind, n] of stripsOf(desk.about))
      for (const leaf of desk.about.strips[kind].has) {
        const value = INSERTED.test(`${kind}/${n}/${leaf}`) ? ctx.kv.get(`audio/${kind}/${n}/${leaf}`) : null;
        const slot = effectOf(value);
        // `FX5L` and `FX1A` are a unit's first half, `FX5R` and `FX1B` its second.
        if (slot && slot === unit.at?.[1]) for (const side of ['', ...(/[LA]$/.test(value) ? 'a' : /[RB]$/.test(value) ? 'b' : 'ab')]) places[side] ??= `${kind}/${n}`;
        if (slot) found.set(slot, [...(found.get(slot) ?? []), [kind, n]]);
      }
    return found;
  }

  function build() {
    for (const s of sections) s.dispose();
    const { def } = unit;
    wanted = null;
    sections = [];
    loading.hidden = !!def;
    if (def) {
      const leaves = Object.keys(def);
      const section = (id, title, parts, wide) => {
        const shown = parts.filter(Boolean);
        if (!shown.length) return;
        sections.push({ el: h('section', { class: `wc-sec${wide ? ' wide' : ''}`, 'data-section': id }, title && h('div', { class: 'sc-sec-h' }, title), ...shown.map((p) => p.el)), update: () => shown.forEach((p) => p.update()), dispose: () => shown.forEach((p) => p.dispose()) });
      };
      const form = (list) => (list.length ? unitForm(ctx, unit, list) : null);
      const own = leaves.filter((leaf) => partOf(leaf) === 'effect' && leaf !== 'model');
      const sideOf = (leaf) => SIDES.find((side) => leaf.startsWith(`par/${side}/`)) ?? '';
      const twice = own.some((leaf) => sideOf(leaf));
      for (const side of ['', ...SIDES]) {
        const mine = own.filter((leaf) => sideOf(leaf) === side);
        const eq = graphicEq(ctx, unit, side ? `par/${side}/geq/` : 'par/geq/', { behind: (edges) => spectrum.layer({ strip: () => places[side], ...edges }) });
        const rest = mine.filter((leaf) => !eq?.leaves.includes(leaf));
        // A long list reads better in the grid's columns than in one.
        const size = side || eq ? rest.length : Math.max(6, Math.ceil(rest.length / 4));
        const title = side ? t('effects.side', { side: side.toUpperCase() }) : twice ? t('effects.shared') : null;
        if (eq) section(`${side}geq`, title, [eq, form(rest)], true);
        else for (let i = 0; i < rest.length; i += size) section(side || `par${i}`, title, [form(rest.slice(i, i + size))]);
      }
      section('feed', t('effects.feed'), [form(leaves.filter((leaf) => !own.includes(leaf) && leaf !== 'model' && !/(^|\/)_/.test(leaf)))]);
      const { enum: models = [], gddOptions } = def.model ?? {};
      model.replaceChildren(...models.map((value) => h('option', { value }, gddOptions?.labels?.[value] ?? value)));
    }
    grid.replaceChildren(...sections.map((s) => s.el));
  }

  function drawSlots(units) {
    const used = insertedIn();
    const rows = units.map(([kind, n]) => ({ n, title: stripTitle(ctx, kind, n), uses: used.get(n) ?? [], on: unit.at?.[1] === n }));
    const now = JSON.stringify(rows.map((r) => [r, r.uses.map((s) => stripTitle(ctx, ...s))]));
    if (now === slotsDrawn) return;
    slotsDrawn = now;
    const focused = document.activeElement?.dataset?.slot;
    slotBars = new Map(rows.map(({ n }) => [n, createMeter(t('effects.out.title'), { across: true })]));
    slots.replaceChildren(
      ...rows.map(({ n, title, uses: strips, on }) => {
        const names = strips.map((s) => stripTitle(ctx, ...s)).join(', ');
        const el = h('button', { type: 'button', class: `we-slot${on ? ' on' : ''}`, 'data-slot': n, 'aria-pressed': String(on), title: names ? t('effects.usedBy', { strips: names }) : title }, h('b', {}, n), h('span', {}, title), h('small', {}, names), slotBars.get(n).el);
        el.addEventListener('click', () => use(['rack', n]));
        return el;
      }),
    );
    if (focused) slots.querySelector(`[data-slot="${focused}"]`)?.focus();
    drawLevels();
    const mine = used.get(unit.at?.[1]) ?? [];
    const names = JSON.stringify(mine.map((s) => [s, stripTitle(ctx, ...s)]));
    if (names === usesDrawn) return;
    usesDrawn = names;
    const opens = detailed(desk.about).map((s) => s.join('/'));
    uses.replaceChildren(
      ...(mine.length ? [h('span', { class: 'sc-hint' }, t('effects.inserted'))] : []),
      ...mine.map((s) => Btn({ label: `${stripLabel(...s)} · ${stripTitle(ctx, ...s)}`, title: t('mixer.select'), disabled: !opens.includes(s.join('/')), onClick: () => ctx.selection.set({ kind: 'audio.strip', id: s.join('/') }) })),
    );
  }

  function drawLevels() {
    const of = (n) => (desk.online ? levelsOf('rack', n) : null);
    for (const [n, bar] of slotBars) {
      const { outL, outR } = of(n) ?? {};
      bar.set(Math.max(outL ?? OFF_DB, outR ?? OFF_DB));
    }
    const open = unit.at && of(unit.at[1]);
    for (const [word, bar] of Object.entries(bars)) bar.set(open?.[word] ?? null);
    takes.forEach((bar, i) => bar.set(open?.[`take${i + 1}`]));
    const told = !!open && takes.some((_, i) => open[`take${i + 1}`] !== null);
    takesRow.hidden = !told;
    takesHint.hidden = !open || told || !takes.length;
    takesTitle.hidden = takesRow.hidden && takesHint.hidden;
  }

  /** A bar for each reduction the model has. */
  function drawTakes() {
    const names = desk.about.effects.takes[unit.get('model')] ?? [];
    if (JSON.stringify(names) === takesDrawn) return;
    takesDrawn = JSON.stringify(names);
    takes = names.map((name) => createTakes([t('meter.takes'), name].filter(Boolean).join(' · ')));
    takesRow.style.setProperty('--n', Math.min(5, names.length));
    takesRow.replaceChildren(...names.map((name, i) => h('span', {}, name, takes[i].el)));
    drawLevels();
  }

  const last = remembered(ctx, 'effect');
  function use(next) {
    if (!unit.use(next)) return;
    last.set(next.join('/'));
    render();
  }

  function render() {
    const units = effectsOf(desk.about);
    none.hidden = setup.shown || !desk.about || units.length > 0;
    main.hidden = setup.shown || !units.length;
    if (!unit.at || !units.length) return;
    drawSlots(units);
    drawTakes();
    const held = unit.get('model');
    if (wanted === held) wanted = null;
    if (document.activeElement !== model || !wanted) model.value = wanted ?? held ?? '';
    model.disabled = !desk.usable || held === undefined || unit.busy('model');
    load.hidden = !wanted;
    load.disabled = !desk.usable;
    if (wanted) load.textContent = t('effects.load', { model: desk.about.effects.names[wanted] ?? wanted });
    for (const s of sections) s.update();
    spectrum.update();
    copying.update();
    if (!desk.online) drawLevels(); // the last level of a desk that is gone is no signal
  }
  const draw = rafThrottle(render);
  watchMeters(ctx, desk, (next) => ((levelsOf = next), drawLevels()), METERING.effects);
  ctx.addDisposer(() => sections.forEach((s) => s.dispose()));

  function follow() {
    const all = effectsOf(desk.about);
    const next = all.find((s) => s.join('/') === last.get()) ?? all[0];
    if (next) use(next);
  }
  follow();
}
