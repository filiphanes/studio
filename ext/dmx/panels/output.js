/**
 * DMX Output: the 512 channels of a universe as the local mirror computes them (~30 Hz while visible) — a bar view
 * (one bar per channel, coloured by channel type) or a grid of values. The header has a button per universe with
 * patched fixtures. Hovering shows the channel, its channel type, value and fixture in the header; clicking selects
 * that fixture (Shift/Ctrl/⌘ adds). The selected fixtures, or those of the selected group, are marked.
 * The preview is the local engine fed from the show's records: with no backend it still shows what the output
 * would be, and a banner says the output is not running.
 */
export const icon = 'monitor'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'monitor';
import { segmented } from '@studio/schema-form';
import { useShow } from '../lib/store.js';
import { nameOf } from '../lib/model.js';
import { CELL, drawGrid, drawWire, GRID } from '../lib/render.js';
import { dmxSelection, injectStyles } from '../lib/ui.js';

const CSS = `
.dmx-out { height:100%; }
.dmx-out canvas { display:block; width:100%; height:100%; min-height:84px; cursor:crosshair; }
.dmx-out canvas.dmx-out-grid { height:368px; background:var(--border); font-family:var(--mono); }
`;

export function mount(el, ctx) {
  const { h, Empty, Banner } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx, { frames: true });
  const model = show.model;
  const sel = dmxSelection(ctx, show);

  const st = ctx.state.get();
  let chosen = st.universe ?? null; // the universe shown while it has fixtures, else the first one
  let grid = !!st.grid;
  let hover = null; // the 1-based channel under the pointer

  // ── header: universes · readout · spacer · grid view ──
  let picker = ctx.header.add(h('span'));
  const readout = ctx.header.addText('', { mono: true, title: t('output.readout') });
  ctx.header.addSpacer();
  const gridBtn = ctx.header.addToggle({
    icon: 'grid',
    title: t('output.gridView'),
    value: grid,
    onChange: (v) => {
      grid = v;
      ctx.state.set({ grid });
      build();
    },
  });

  const banner = Banner({ level: 'warn', hidden: true }, t('common.outputDown'));
  const errText = h('span');
  const errBanner = Banner({ level: 'err', hidden: true }, errText);
  const body = h('div', { class: 'dmx-out' });
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), banner, errBanner, h('div', { class: 'sc-scroll' }, body)));

  // The universe shown: { u, cv, seen, flags, look, px }. `seen` is what the canvas shows (drawGrid's cells, or the bars'
  // frame), `flags` the marks on the cells, `look` the grid's colours and scale, `px` the device pixels per CSS pixel.
  let view = null;
  let structure = '';
  /** The universe to show, null without patched fixtures. */
  const universe = (all) => (all.includes(chosen) ? chosen : (all[0] ?? null));

  const ownerOf = (ch) => show.maps().owner.get(view.u)?.[ch - 1] || 0;
  const pointAt = (ch, e) => {
    if (e?.type === 'click') {
      const f = ch && ownerOf(ch);
      if (f) e.shiftKey || e.metaKey || e.ctrlKey ? sel.toggleFixture(f, { add: true }) : sel.selectFixtures([f]);
    }
    if (ch === (hover ?? 0)) return;
    hover = ch || null;
    mark();
    showReadout();
    paint();
  };
  function showReadout() {
    if (!hover || !view) return readout.set('');
    const { u } = view;
    const v = show.wire(u)?.[hover - 1] ?? 0;
    const name = show.maps().names.get(u)?.[hover - 1];
    const f = ownerOf(hover);
    readout.set([`U${u}.${hover}`, name, `${v} (${Math.round((v / 255) * 100)}%)`, f ? `${f} ${nameOf(model, 'fixture', f)}` : t('output.unpatched')].filter(Boolean).join(' · '));
  }

  function buildPicker(all, u) {
    const next = segmented({
      options: all.map((x) => ({ value: x, label: String(x), title: `${t('output.universe')} ${x}` })),
      value: u,
      label: t('output.universe'),
      onChange: (v) => {
        chosen = v;
        ctx.state.set({ universe: v });
        build();
      },
    }).el;
    next.hidden = !all.length;
    picker.replaceWith(next);
    picker = next;
  }

  let listed = ''; // the universes the header has buttons for
  function build() {
    const all = show.universes();
    const u = universe(all);
    if (listed !== all.join()) {
      listed = all.join();
      buildPicker(all, u);
    }
    gridBtn.value = grid;
    structure = JSON.stringify([all, u, grid]);
    hover = null;
    showReadout();
    if (u == null) {
      view = null;
      body.replaceChildren(Empty(t('output.none'), t('output.noneHint')));
      return;
    }
    const cv = h('canvas', { class: grid ? 'dmx-out-grid' : null, role: 'img', 'aria-label': `${t('output.universe')} ${u}` });
    const at = (e) => {
      const r = cv.getBoundingClientRect();
      const cell = (pos, size, n) => Math.min(n - 1, Math.max(0, Math.floor((pos / size) * n)));
      if (!grid) return cell(e.clientX - r.left, r.width, 512) + 1;
      return cell(e.clientY - r.top, r.height, GRID.rows) * GRID.cols + cell(e.clientX - r.left, r.width, GRID.cols) + 1;
    };
    cv.addEventListener('pointermove', (e) => pointAt(at(e), e));
    cv.addEventListener('pointerleave', () => pointAt(0));
    cv.addEventListener('click', (e) => pointAt(at(e), e));
    view = { u, cv, seen: new Int32Array(512), flags: new Uint8Array(512), look: null, px: 0 };
    body.replaceChildren(cv);
    sizeCanvas();
    mark();
    paint();
  }

  const density = () => Math.min(2, window.devicePixelRatio || 1);
  /** Fit the canvas to the panel; whatever it showed has to be drawn again. */
  function sizeCanvas() {
    if (!view) return;
    const { cv, seen } = view;
    const px = (view.px = density());
    cv.width = Math.max(256, Math.round(cv.clientWidth * px));
    cv.height = Math.max(84, Math.round(cv.clientHeight * px));
    seen.fill(-1);
    if (!grid) return;
    const css = getComputedStyle(cv);
    const color = (name) => css.getPropertyValue(name).trim();
    view.look = { px, font: css.fontFamily, ground: color('--bg-deep'), ink: color('--text'), accent: color('--accent') };
  }
  const ro = new ResizeObserver(() => {
    sizeCanvas();
    paint();
  });
  ro.observe(body);
  ctx.addDisposer?.(() => ro.disconnect());

  /** The fixtures to mark: those of the selected group, else the selected ones. */
  const marked = () => {
    const s = sel.current();
    return s.kind === 'dmx.group' ? show.groupIds(s.id) : sel.fixtures();
  };
  let marks = []; // the channel spans of the marked fixtures (`strong`) and of the hovered one: [{ from, to, strong }]
  /** Set the marks again: the selection, the patch or the hovered channel changed. */
  function mark() {
    if (!view) return;
    const { rangeOf } = show.index();
    const span = (id, strong) => {
      const r = rangeOf.get(id);
      return r?.universe === view.u ? [{ from: r.from, to: r.to, strong }] : [];
    };
    marks = [...marked().flatMap((id) => span(id, true)), ...(hover ? span(ownerOf(hover), false) : [])];
    const { flags, seen } = view;
    if (!grid) return seen.fill(-1);
    flags.fill(0);
    for (const m of marks) if (m.strong) for (let c = m.from; c <= Math.min(m.to, 512); c++) flags[c - 1] = CELL.sel | (c === m.from ? CELL.first : 0);
    if (hover) flags[hover - 1] |= CELL.hover;
  }

  /** Draw what changed: a universe that stands still costs nothing. */
  function paint() {
    if (!view) return;
    if (view.px !== density()) sizeCanvas(); // the window is on another screen now
    const { u, cv, seen, flags, look } = view;
    const frame = show.wire(u);
    const colors = show.maps().colors.get(u);
    if (grid) return drawGrid(cv, seen, frame, colors, flags, look);
    let same = true;
    for (let i = 0; i < 512; i++) {
      const now = frame ? frame[i] | ((colors?.[i] ?? 0) << 8) : 0;
      if (seen[i] !== now) [seen[i], same] = [now, false];
    }
    if (!same) drawWire(cv, frame, colors, marks);
  }

  show.onFrame(() => {
    paint();
    if (hover) showReadout();
  });
  const render = (change) => {
    banner.hidden = ctx.backend.online;
    const ms = show.mirrorState;
    errBanner.hidden = !ms.error;
    errText.textContent = ms.error ? t('common.mirrorError', { error: ms.error }) : '';
    const all = show.universes();
    if (change?.all || JSON.stringify([all, universe(all), grid]) !== structure) return build();
    if (change?.structural || ['fixture', 'fixture-type', 'group'].some((k) => change?.kinds.has(k))) mark();
    paint();
  };
  show.on(render);
  sel.on(() => {
    mark();
    paint();
  });
  ctx.backend.onChange(() => render());
  build();
  render();
}
