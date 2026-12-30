/**
 * Desk channel: everything about the selected strip, as sections of forms over what the desk says it has (lib/unit.js). An
 * equaliser of plain bands also has its curve, with a handle per band.
 *
 * Follows the layout's selection (`audio.strip`), also to another desk; the header picks and steps too. Phantom power is the one control that holds.
 */
export const icon = 'sliders'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { paramSlider } from '@studio/schema-form';
import { COPY_CSS, copyView } from '../lib/copy.js';
import { bandsOf, curve, hzToPosition, positionToHz, shapeOf } from '../lib/eq.js';
import { createTakes } from '../lib/fader.js';
import { GEQ_CSS, graphicEq } from '../lib/geq.js';
import { partOf } from '../lib/parts.js';
import { SPECTRUM_CSS, spectrumBehind } from '../lib/spectrum.js';
import { createStrip, injectStripCss } from '../lib/strip.js';
import { LABELS, VCA, abilityOf, dbToPosition, formatDb, positionToDb, stripLabel, stripsOf } from '../lib/model.js';
import { deskPanel, followDesk, remembered, stateButton, stripColor, stripName, stripTitle, watchMeters } from '../lib/ui.js';
import { UNIT_CSS, nameOf, openUnit, unitForm } from '../lib/unit.js';
import { vcasOf } from '../lib/vca.js';

const PHANTOM = 'input/phantom';
/** The sections, by the names of the parameters. `on`: the switch in the heading; `takes`: its gain reduction beside it; `fold`: closed until asked for. */
const SECTIONS = [
  { id: 'input', prefix: 'input/' },
  { id: 'filter', prefix: 'filter/' },
  { id: 'gate', prefix: 'gate/', on: 'gate/on', takes: 'gate' },
  { id: 'dyn', prefix: 'dyn/', on: 'dyn/on', takes: 'dyn' },
  { id: 'eq', prefix: 'eq/', on: 'eq/on', curve: true, wide: true },
  { id: 'loudness', prefix: 'loudness/', on: 'loudness/on' },
  { id: 'geq', prefix: 'geq/', wide: true, fold: true },
  { id: 'sends', wide: true },
  { id: 'groups' },
  { id: 'peq', prefix: 'peq/', on: 'peq/on', curve: true, fold: true, wide: true },
  { id: 'gatekey', prefix: 'gatekey/', fold: true },
  { id: 'dynkey', prefix: 'dynkey/', fold: true },
  { id: 'dynxo', prefix: 'dynxo/', fold: true },
  { id: 'inserts', prefix: 'insert/', fold: true },
  { id: 'patch', prefix: 'source/', fold: true },
  { id: 'delay', prefix: 'delay/', fold: true },
  { id: 'automix', prefix: 'automix/', fold: true },
  { id: 'setup', prefix: '', fold: true },
];
/** The groups a strip is in: a button each. */
const GROUPS = [['dcas', 'dca'], ['mutegroups', 'mgrp']];
/** The strip's own parameters that are shown elsewhere. */
const IN_STRIP = new Set(['mute', 'fader', 'pan', 'solo', 'silenced', 'dcas', 'mutegroups']);
const EQ_DB = 18;

const CHANNEL_CSS = `
.wc { flex:1; min-height:0; display:flex; gap:1px; background:var(--border); }
.wc-strip { flex:0 0 92px; display:flex; }
.wc-strip .wm-strip { max-width:none; }
.wc-sec > summary { cursor:pointer; }
.wc-sec > summary:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.wc-switch { min-width:64px; height:28px; letter-spacing:0; }
.wc-switch.on { background:var(--accent-fill); }
.wc-phantom { display:flex; align-items:center; gap:8px; padding:4px 6px; }
.wc-phantom .sc-btn { height:32px; min-width:120px; }
.wc-phantom .sc-btn.live { background:var(--warn); color:var(--on-warn); }
.wc-eq { position:relative; height:220px; margin:0 6px 4px; background:var(--bg-deep); border:1px solid var(--border); overflow:hidden; touch-action:none; }
.wc-eq svg { position:absolute; inset:0; width:100%; height:100%; }
.wc-eq line { stroke:var(--border); vector-effect:non-scaling-stroke; }
.wc-eq line.zero { stroke:var(--border-strong); }
.wc-eq path { fill:none; stroke:var(--text); stroke-width:2; vector-effect:non-scaling-stroke; }
.wc-eq.bypassed path { stroke:var(--text-faint); stroke-dasharray:4 3; }
.wc-eq small { position:absolute; bottom:1px; translate:-50%; font:9px/1 var(--mono); color:var(--text-faint); pointer-events:none; }
.wc-band { position:absolute; width:34px; height:34px; margin:-17px; padding:0; border:0; background:transparent; cursor:grab; touch-action:none; }
.wc-band::after { content:attr(data-band); position:absolute; inset:6px; border:1px solid var(--text-dim); background:var(--header-2); color:var(--text); font:700 10px/20px var(--mono); text-align:center; }
.wc-band.is-sel { z-index:1; }
.wc-band.is-sel::after { background:var(--accent-fill); border-color:var(--accent); }
.wc-band:focus-visible { outline:2px solid var(--accent); outline-offset:-4px; }
.wc-sends { display:grid; grid-template-columns:repeat(auto-fill, minmax(min(100%, 340px), 1fr)); gap:1px 8px; padding:0 6px; }
.wc-groups { display:grid; grid-template-columns:repeat(auto-fill, minmax(84px, 1fr)); gap:2px; padding:2px 6px 4px; }
.wc-groups .sc-btn { min-height:32px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.wc-groups .sc-btn.on { background:var(--accent-fill); }
.wc-send { display:grid; grid-template-columns:4px minmax(60px, 90px) 78px 1fr auto; gap:1px 6px; align-items:center; min-height:32px; }
.wc-send > i { align-self:stretch; margin:2px 0; background:var(--wm-c); }
.wc-send > span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:600 11.5px/1.2 var(--sans); }
.wc-send .sf-slider { --cell-h:30px; }
.wc-send .wg-mute { height:30px; }
.wc-send select { height:30px; }
`;

export function mount(container, ctx) {
  deskPanel(container, ctx, openDesk, { followsSelection: true });
}

function openDesk(container, ctx, deskId) {
  const { h, Btn, Empty, Select, confirmable, rafThrottle } = ctx.ui;
  const { t } = ctx;
  injectStripCss(ctx);
  ctx.ui.injectCss('audio-channel', UNIT_CSS + CHANNEL_CSS + GEQ_CSS + COPY_CSS + SPECTRUM_CSS);

  let view = null; // the strip's fader column
  let sections = []; // [{ el, keys, update(), hold }]
  const openFolds = new Set();

  const column = h('div', { class: 'wc-strip' });
  const grid = h('div', { class: 'wc-grid' });
  const loading = Empty(t('channel.loading'));
  const body = h('div', { class: 'wc-body' }, loading, grid);
  const copying = copyView(ctx, {
    desk: () => desk,
    source: () => unit.source,
    nameOf: (leaf) => titleOf(leaf),
    onToggle: (on) => {
      body.hidden = on;
      copyButton.setActive(on);
    },
  });
  const main = h('div', { class: 'wc' }, column, body, copying.el);
  const desk = followDesk(ctx, deskId, () => render(), (before) => {
    // Strips that come and go beside the one that is open leave it as it is, also what somebody is dragging in it.
    if (!unit.at || abilityOf(before, ...unit.at) !== abilityOf(desk.about, ...unit.at)) unit.reset();
    if (!before || before.type !== desk.about.type || before.mix !== desk.about.mix) copying.reset();
    follow();
  });
  container.append(h('div', { class: 'wg sc-view' }, desk.el, main));
  /** The strips that have more than a mixer shows. */
  const strips = () => stripsOf(desk.about, (k) => k.detail);

  const unit = openUnit(ctx, desk, { onDef: () => build(), onChange: () => draw(), also: /\/(name|color)$|^(rta|vca)\// });
  const { get, send, busy } = unit;
  const spectrum = spectrumBehind(ctx, desk, () => unit.writer);
  const behind = (edges) => spectrum.layer({ strip: () => unit.at?.join('/'), ...edges });

  // ── header ──
  const picker = ctx.header.addSelect({ title: t('channel.pick'), options: [], onChange: (value) => pick(value) });
  const step = (by) => {
    if (!unit.at) return;
    const all = strips();
    const at = all.findIndex((s) => s.join('/') === unit.at.join('/'));
    pick(all[(at + by + all.length) % all.length].join('/'));
  };
  ctx.header.addButton({ icon: 'chevronLeft', title: t('channel.previous'), onClick: () => step(-1) });
  ctx.header.addButton({ icon: 'chevronRight', title: t('channel.next'), onClick: () => step(1) });
  const copyButton = ctx.header.addButton({ icon: 'copy', title: t('copy.open'), onClick: () => copying.toggle() });
  const pick = (id) => ctx.selection.set({ kind: 'audio.strip', channel: desk.id, id });
  let optionsShown = '';
  const drawPicker = () => {
    const options = strips().map(([kind, n]) => ({ value: `${kind}/${n}`, label: stripName(desk, kind, n) }));
    const now = JSON.stringify(options);
    if (now !== optionsShown && document.activeElement !== picker.el) {
      optionsShown = now;
      picker.setOptions(options);
    }
    picker.value = unit.at.join('/');
  };

  // ── sections ──

  /** A switch in a section's heading. */
  function switchButton(leaf) {
    const el = h('button', { type: 'button', class: 'sc-btn wc-switch' });
    el.addEventListener('click', (e) => {
      e.preventDefault(); // in a summary, a press on the switch does not fold
      send(leaf, get(leaf) !== true);
    });
    return {
      el,
      update() {
        const on = get(leaf) === true;
        el.classList.toggle('on', on);
        el.setAttribute('aria-pressed', String(on));
        el.textContent = on ? t('on') : t('off');
        el.disabled = !desk.usable || busy(leaf);
      },
    };
  }

  /** A parameter in words, with the band, side or bus it is of: "Equaliser: 2 Frequency". */
  const titleOf = (leaf) => {
    const part = partOf(leaf);
    const send = /^send\/(\w+)\/(\d+)\//.exec(leaf);
    const band = /^p?eq\/(\w+)\//.exec(leaf)?.[1].toUpperCase();
    return `${t(`part.${part}`)}: ${send ? `${stripLabel(send[1], send[2])} ` : band ? `${band} ` : ''}${t(nameOf(t, leaf))}`;
  };

  const form = (leaves) => unitForm(ctx, unit, leaves);

  /** A bus of an X-Air has both equalisers, and hears the one its mode names. */
  const parametric = () => (get('eq/mode') ?? 'PEQ') === 'PEQ';

  /** The curve and its handles; the parameters of the chosen band are a form under it. */
  function equaliser(prefix, on) {
    const layer = behind();
    const bands = bandsOf(unit.def, prefix);
    const W = 200;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} 100`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const y = (db) => 50 - (db / EQ_DB) * 50;
    const line = (x1, y1, x2, y2, zero) => {
      const l = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      for (const [k, v] of Object.entries({ x1, y1, x2, y2 })) l.setAttribute(k, v);
      if (zero) l.setAttribute('class', 'zero');
      svg.append(l);
    };
    const hz = [50, 100, 200, 500, 1000, 2000, 5000, 10000];
    for (const f of hz) line(hzToPosition(f) * W, 0, hzToPosition(f) * W, 100);
    for (const db of [-12, -6, 0, 6, 12]) line(0, y(db), W, y(db), db === 0);
    svg.append(path);
    const plot = h('div', { class: 'wc-eq' }, ...hz.map((f) => h('small', { style: `left:${hzToPosition(f) * 100}%` }, f >= 1000 ? `${f / 1000}k` : f)));
    plot.prepend(layer.el, svg);
    const detail = h('div');
    let chosen = null;
    let bandForm = null;
    const choose = (band) => {
      if (band === chosen) return;
      chosen = band;
      bandForm?.dispose();
      bandForm = form([band.gain, band.freq, band.q, band.type].filter(Boolean));
      detail.replaceChildren(bandForm.el);
      update();
    };
    const limit = (leaf, value) => Math.min(unit.def[leaf].maximum, Math.max(unit.def[leaf].minimum, value));
    let drag = null; // { band, pointerId, x, y, freq, gain }
    const handles = bands.map((band) => {
      const el = h('button', { type: 'button', class: 'wc-band', 'data-band': band.id.toUpperCase(), 'aria-label': t('eq.band', { band: band.id.toUpperCase() }), title: t('eq.drag') });
      el.addEventListener('focus', () => choose(band));
      el.addEventListener('pointerdown', (e) => {
        if (drag || e.button !== 0 || !desk.usable || get(band.freq) === undefined) return;
        choose(band);
        el.setPointerCapture(e.pointerId);
        drag = { band, pointerId: e.pointerId, x: e.clientX, y: e.clientY, at: hzToPosition(get(band.freq)), gain: get(band.gain), freq: get(band.freq) };
      });
      el.addEventListener('pointermove', (e) => {
        if (drag?.pointerId !== e.pointerId) return;
        const fine = e.shiftKey ? 0.1 : 1;
        drag.at += ((e.clientX - drag.x) / plot.clientWidth) * fine;
        drag.gain -= ((e.clientY - drag.y) / plot.clientHeight) * 2 * EQ_DB * fine;
        [drag.x, drag.y] = [e.clientX, e.clientY];
        move(band, positionToHz(drag.at), drag.gain);
      });
      const end = (e) => {
        if (drag?.pointerId !== e.pointerId) return;
        drag = null;
        update();
      };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
      plot.append(el);
      return { band, el };
    });
    const live = new Map(); // leaf → the value on its way, so the curve follows the finger and not the network
    function move(band, freq, gain) {
      const next = [[band.freq, Number(limit(band.freq, freq).toPrecision(3))], [band.gain, Math.round(limit(band.gain, gain) * 10) / 10]];
      for (const [leaf, value] of next) {
        if (value === (live.get(leaf) ?? get(leaf))) continue;
        live.set(leaf, value);
        send(leaf, value);
      }
      update();
    }
    const value = (leaf) => live.get(leaf) ?? get(leaf);
    function update() {
      for (const leaf of live.keys()) if (!busy(leaf)) live.delete(leaf);
      plot.classList.toggle('bypassed', get(on) !== true || (prefix === 'eq/' && !parametric()));
      const known = bands.filter((b) => [b.gain, b.freq, b.q].every((leaf) => value(leaf) !== undefined));
      const shapes = known.map((b) => ({ shape: shapeOf(b.id, b.type && value(b.type)), freq: value(b.freq), gain: value(b.gain), q: value(b.q) }));
      path.setAttribute('d', curve(shapes, W + 1).map((db, i) => `${i ? 'L' : 'M'}${i} ${y(Math.max(-EQ_DB * 1.1, Math.min(EQ_DB * 1.1, db))).toFixed(2)}`).join(''));
      for (const { band, el } of handles) {
        el.hidden = !known.includes(band);
        if (el.hidden) continue;
        el.style.left = `${hzToPosition(value(band.freq)) * 100}%`;
        el.style.top = `${y(value(band.gain))}%`;
        el.classList.toggle('is-sel', band === chosen);
        el.title = `${Math.round(value(band.freq))} Hz · ${formatDb(value(band.gain))} dB · ${t('eq.drag')}`;
      }
      bandForm?.update();
    }
    if (bands.length) choose(bands[Math.floor(bands.length / 2)]);
    return { el: h('div', {}, plot, detail), button: layer.button, leaves: bands.flatMap((b) => [b.gain, b.freq, b.q, b.type]).filter(Boolean), update, dispose: () => (bandForm?.dispose(), layer.dispose()) };
  }

  /** Phantom power: a second click confirms, both ways, because it can damage a device and a switched-off microphone is silent. */
  function phantom() {
    const btn = confirmable(h('button', { type: 'button', class: 'sc-btn', 'data-phantom': '' }), { onConfirm: () => send(PHANTOM, get(PHANTOM) !== true) });
    return {
      el: h('div', { class: 'wc-phantom' }, btn),
      update() {
        const on = get(PHANTOM) === true;
        btn.classList.toggle('live', on);
        btn.textContent = on ? t('phantom.on') : t('phantom.off');
        btn.disabled = !desk.usable || unit.def[PHANTOM].readOnly === true;
      },
    };
  }

  /** One way out of the strip: its switch, level and tap point, as far as the desk has them. */
  function route(path, title, color) {
    const level = unit.def[`${path}/level`] && `${path}/level`;
    const tap = unit.def[`${path}/tap`] && `${path}/tap`;
    const on = unit.def[`${path}/on`] && stateButton(ctx, { labels: { on: t('send.on'), off: t('send.off') }, title: t('send.title'), tone: 'send', onPress: (next) => send(`${path}/on`, next) });
    const slider =
      level &&
      paramSlider({
        min: 0,
        max: 1,
        step: 0.0025,
        label: t('send.fader', { strip: title() }),
        formatValue: (pos) => `${formatDb(positionToDb(pos))} dB`,
        editValue: (pos) => formatDb(positionToDb(pos)).replace('+', ''),
        parseText: (text) => {
          if (/∞|oo/.test(text)) return 0;
          const n = parseFloat(text);
          return Number.isFinite(n) && n <= 10 ? dbToPosition(parseFloat(text.replace(',', '.'))) : null;
        },
        onChange: (pos) => send(level, positionToDb(pos)),
      });
    slider?.el.addEventListener('keydown', (e) => e.key === 'End' && (e.preventDefault(), e.stopImmediatePropagation()), true);
    const choice = tap && Select({ options: unit.def[tap].enum.map((v) => ({ value: v, label: v })), title: t('send.tap') });
    choice?.addEventListener('change', () => send(tap, choice.value));
    const name = h('span');
    const el = h('div', { class: 'wc-send', 'data-route': path }, h('i'), name, on?.el ?? h('span'), slider?.el ?? h('span'), choice ?? h('span'));
    let shown;
    return {
      el,
      update() {
        name.textContent = title();
        el.style.setProperty('--wm-c', color());
        on?.set({ on: get(`${path}/on`) === true, disabled: !desk.usable || get(`${path}/on`) === undefined || busy(`${path}/on`) });
        if (slider) {
          slider.input.disabled = !desk.usable || get(level) === undefined;
          if (!busy(level) && get(level) !== shown) {
            shown = get(level);
            slider.set(shown === undefined ? null : dbToPosition(shown));
          }
        }
        if (choice) {
          choice.disabled = !desk.usable;
          if (document.activeElement !== choice && !busy(tap)) choice.value = String(get(tap));
        }
      },
    };
  }

  function sends() {
    const order = ['main', ...Object.keys(LABELS).filter((kind) => kind !== 'main')];
    const paths = [...new Set(Object.keys(unit.def).map((leaf) => /^send\/\w+\/\d+/.exec(leaf)?.[0]).filter(Boolean))].map((path) => [path, ...path.split('/').slice(1)]);
    paths.sort((a, b) => order.indexOf(a[1]) - order.indexOf(b[1]) || a[2] - b[2]);
    const rows = paths.map(([path, to, n]) => route(path, () => stripTitle(desk, to, n), () => stripColor(desk, to, n)));
    if (!rows.length) return null;
    const linked = h('div', { class: 'sc-hint' });
    return {
      el: h('div', {}, linked, h('div', { class: 'wc-sends' }, ...rows.map((r) => r.el))),
      update() {
        const vca = vcasOf(desk.get, desk.about?.strips[VCA]?.count ?? 0).find((v) => v.linkSends && v.strips.includes(unit.at?.join('/')));
        linked.hidden = !vca;
        if (vca) linked.textContent = t('vca.linkedIn', { vca: stripName(desk, VCA, vca.n) });
        for (const r of rows) r.update();
      },
    };
  }

  /** The DCAs and mute groups the strip belongs to: a press puts it in or takes it out. */
  function groups() {
    const buttons = GROUPS.filter(([leaf]) => unit.def[leaf]).flatMap(([leaf, kind]) =>
      unit.def[leaf].items.enum.map((n) => {
        const el = h('button', { type: 'button', class: 'sc-btn', 'data-group': `${kind}/${n}` });
        el.addEventListener('click', () => {
          const held = get(leaf) ?? [];
          send(leaf, held.includes(n) ? held.filter((m) => m !== n) : [...held, n].sort((a, b) => a - b));
        });
        return { el, leaf, kind, n };
      }),
    );
    if (!buttons.length) return null;
    return {
      el: h('div', { class: 'wc-groups' }, ...buttons.map((b) => b.el)),
      update() {
        for (const { el, leaf, kind, n } of buttons) {
          const on = get(leaf)?.includes(n) === true;
          el.textContent = stripTitle(desk, kind, n);
          el.classList.toggle('on', on);
          el.setAttribute('aria-pressed', String(on));
          el.disabled = !desk.usable || get(leaf) === undefined || busy(leaf);
        }
      },
    };
  }

  function buildSection({ id, prefix, on, takes, fold, wide, curve: curved }) {
    const parts = [];
    let show = null; // the button of the spectrum behind the curve
    if (id === 'sends') parts.push(sends());
    else if (id === 'groups') parts.push(groups());
    else if (id === 'geq') parts.push(graphicEq(ctx, unit, prefix, { active: () => get('eq/on') === true && !parametric(), behind }));
    else {
      const inside = Object.keys(unit.def).filter((leaf) => (prefix === '' ? !leaf.includes('/') && !leaf.startsWith('_') && !IN_STRIP.has(leaf) : leaf.startsWith(prefix)));
      if (!inside.length) return null;
      const taken = new Set([on, PHANTOM]);
      if (inside.includes(PHANTOM)) parts.push(phantom());
      if (curved) {
        const eq = equaliser(prefix, on);
        if (eq.leaves.length) {
          parts.push(eq);
          show = eq.button;
        } else eq.dispose();
        for (const leaf of eq.leaves) taken.add(leaf);
      }
      const rest = inside.filter((leaf) => !taken.has(leaf));
      if (rest.length) parts.push(form(rest));
    }
    const shown = parts.filter(Boolean);
    if (!shown.length) return null;
    const button = on && unit.def[on] ? switchButton(on) : null;
    const taken = takes ? { ...createTakes(t('meter.takes')), kind: takes, update() {} } : null;
    const content = shown.map((p) => p.el);
    shown.push(...[button, taken].filter(Boolean));
    const heading = [t(`channel.${id}`), h('span', { class: 'sc-grow' }), show, taken?.el, button?.el];
    const cls = `wc-sec${wide ? ' wide' : ''}`;
    let el;
    if (fold) {
      el = h('details', { class: cls, 'data-section': id }, h('summary', {}, ...heading), ...content);
      el.open = openFolds.has(id);
      el.addEventListener('toggle', () => (el.open ? openFolds.add(id) : openFolds.delete(id)));
    } else el = h('section', { class: cls, 'data-section': id }, h('div', { class: 'sc-sec-h' }, ...heading), ...content);
    return { el, taken, update: () => shown.forEach((p) => p.update()), dispose: () => shown.forEach((p) => p.dispose?.()) };
  }

  function build() {
    for (const s of sections) s.dispose();
    sections = unit.def ? SECTIONS.map(buildSection).filter(Boolean) : [];
    grid.replaceChildren(...sections.map((s) => s.el));
    loading.hidden = !!unit.def;
  }

  const last = remembered(ctx, 'strip', desk);
  function use(next) {
    if (!unit.use(next)) return;
    view?.fader.release();
    last.set(next.join('/'));
    view = createStrip({ ctx, desk, writer: unit.writer }, ...next);
    column.replaceChildren(view.el);
    render();
  }

  function render() {
    if (!unit.at) return;
    drawPicker();
    view?.update();
    for (const s of sections) s.update();
    spectrum.update();
    copying.update();
  }
  const draw = rafThrottle(render);
  ctx.addDisposer(() => sections.forEach((s) => s.dispose()));

  watchMeters(ctx, desk, (levelsOf) => {
    if (!unit.at) return;
    const levels = levelsOf(...unit.at);
    view?.fader.meter(levels);
    for (const { taken } of sections) taken?.set(desk.online ? levels?.[taken.kind] : null);
  });

  function follow() {
    const all = strips();
    const find = (id) => all.find((s) => s.join('/') === id);
    const { channel, id } = ctx.selection.get('audio');
    const next = (channel === desk.id ? find(id) : null) ?? (unit.at && find(unit.at.join('/'))) ?? find(last.get()) ?? all[0];
    if (next) use(next);
  }
  ctx.selection.on(() => {
    if (ctx.selection.get('audio').channel !== desk.id) return; // of another desk: the panel goes there
    follow();
    if (unit.at) spectrum.follow(unit.at.join('/'));
  });
  follow();
}
