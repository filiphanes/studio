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
import { drawWire, PALETTE } from '../lib/render.js';
import { dmxSelection, injectStyles } from '../lib/ui.js';

const COLS = 32;

const CSS = `
.dmx-out { height:100%; }
.dmx-out canvas { display:block; width:100%; height:100%; min-height:84px; cursor:crosshair; }
.dmx-out-grid { display:grid; grid-template-columns:repeat(${COLS}, minmax(0, 1fr)); gap:1px; background:var(--border); border-bottom:1px solid var(--border); }
.dmx-out-grid > i { position:relative; display:block; height:22px; background:var(--bg-deep); font:600 9px/22px var(--mono); font-style:normal; text-align:center; color:var(--text-faint); contain:strict; cursor:crosshair; }
.dmx-out-grid > i > b { position:absolute; inset:0; transform:scaleY(0); transform-origin:bottom; opacity:.55; pointer-events:none; }
.dmx-out-grid > i > span { position:relative; pointer-events:none; }
.dmx-out-grid > i.on { color:var(--text); }
.dmx-out-grid > i.sel { background:color-mix(in srgb, var(--accent) 38%, var(--bg-deep)); color:var(--text); }
.dmx-out-grid > i.sel::after { content:''; position:absolute; inset:0; border-top:2px solid var(--accent); pointer-events:none; }
.dmx-out-grid > i.first::after { border-left:2px solid var(--accent); }
.dmx-out-grid > i.hov { outline:1px solid var(--text); outline-offset:-1px; }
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

  let view = null; // { u, cv } or { u, cells, last: Int16Array } of the universe shown
  let structure = '';
  /** The universe to show, null without patched fixtures. */
  const universe = (all) => (all.includes(chosen) ? chosen : (all[0] ?? null));

  const ownerOf = (ch) => show.maps().owner.get(view.u)?.[ch - 1] || 0;
  const pointAt = (ch, e) => {
    hover = ch || null;
    mark();
    if (e?.type === 'click' && ch) {
      const f = ownerOf(ch);
      if (f) e.shiftKey || e.metaKey || e.ctrlKey ? sel.toggleFixture(f, { add: true }) : sel.selectFixtures([f]);
    }
    showReadout();
    if (!grid) paint();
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
    if (grid) {
      const g = h('div', { class: 'dmx-out-grid' });
      const cells = Array.from({ length: 512 }, (_, i) => {
        const fill = h('b');
        const txt = h('span', {}, '');
        return { c: h('i', { title: String(i + 1), 'data-ch': String(i + 1) }, fill, txt), fill, txt };
      });
      g.append(...cells.map((x) => x.c));
      const at = (e) => Number(e.target.closest?.('i')?.dataset.ch) || 0;
      const point = (ch) => {
        cells[(hover ?? 0) - 1]?.c.classList.remove('hov');
        cells[ch - 1]?.c.classList.add('hov');
      };
      g.addEventListener('pointermove', (e) => {
        const ch = at(e);
        if (ch === (hover ?? 0)) return;
        point(ch);
        pointAt(ch, e);
      });
      g.addEventListener('pointerleave', () => {
        point(0);
        pointAt(0);
      });
      g.addEventListener('click', (e) => pointAt(at(e), e));
      view = { u, cells, last: new Int16Array(512).fill(-1) };
      body.replaceChildren(g);
    } else {
      const cv = h('canvas');
      const at = (e) => {
        const r = cv.getBoundingClientRect();
        return Math.min(512, Math.max(1, Math.floor(((e.clientX - r.left) / r.width) * 512) + 1));
      };
      cv.addEventListener('pointermove', (e) => pointAt(at(e), e));
      cv.addEventListener('pointerleave', () => pointAt(0));
      cv.addEventListener('click', (e) => pointAt(at(e), e));
      view = { u, cv };
      body.replaceChildren(cv);
    }
    sizeCanvas();
    mark();
    paint(true);
  }

  const sizeCanvas = () => {
    const cv = view?.cv;
    if (!cv) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const [w, hh] = [Math.max(256, Math.round(cv.clientWidth * dpr)), Math.max(84, Math.round(cv.clientHeight * dpr))];
    if (cv.width !== w) cv.width = w;
    if (cv.height !== hh) cv.height = hh;
  };
  const ro = new ResizeObserver(() => {
    sizeCanvas();
    paint(true);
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
    if (!view.cells) return;
    const own = new Map(); // channel → whether a fixture starts there
    for (const m of marks) if (m.strong) for (let c = m.from; c <= m.to; c++) own.set(c, c === m.from);
    view.cells.forEach(({ c }, i) => {
      c.classList.toggle('sel', own.has(i + 1));
      c.classList.toggle('first', own.get(i + 1) === true);
    });
  }

  function paint(force = false) {
    if (!view) return;
    const { u, cv, cells, last } = view;
    const frame = show.wire(u);
    const colors = show.maps().colors.get(u);
    if (cv) return drawWire(cv, frame, colors, marks);
    for (let i = 0; i < 512; i++) {
      const val = frame ? frame[i] : 0;
      const cell = cells[i];
      if (force || last[i] !== val) {
        last[i] = val;
        cell.txt.textContent = val ? String(val) : '';
        cell.fill.style.transform = `scaleY(${val / 255})`;
        cell.fill.style.background = PALETTE[colors?.[i] ?? 0] ?? PALETTE[0];
        cell.c.classList.toggle('on', val > 0);
      }
    }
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
    paint(true);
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
