/**
 * Monitor: the 512 channels of each universe as the local mirror computes them (~30 Hz while visible) — a bar view
 * (one bar per channel, coloured by channel type) or a grid of values. Hovering shows the channel, its channel type,
 * value and fixture in the header; clicking selects that fixture (Shift/Ctrl/⌘ adds). Selected fixtures are marked.
 * The preview is the local engine fed from the show's records: with no backend it still shows what the output
 * would be, and a banner says the output is not running.
 */
export const icon = 'monitor'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'monitor';
import { useShow } from '../lib/store.js';
import { nameOf } from '../lib/model.js';
import { drawWire, PALETTE } from '../lib/render.js';
import { dmxSelection, injectStyles, setOptions } from '../lib/ui.js';

const ALL = 'all';
const COLS = 32;

const CSS = `
.dmx-mon { padding:4px 6px 8px; }
.dmx-mon-u { margin-bottom:8px; }
.dmx-mon-h { display:flex; gap:6px; align-items:baseline; font:700 9.5px/1 var(--sans); letter-spacing:.12em; text-transform:uppercase; color:var(--text-faint); padding:4px 0; }
.dmx-mon-h .dmx-mono { letter-spacing:0; text-transform:none; }
.dmx-mon canvas { display:block; width:100%; height:84px; cursor:crosshair; border:1px solid var(--border); }
.dmx-mon-grid { display:grid; grid-template-columns:repeat(${COLS}, minmax(0, 1fr)); gap:1px; background:var(--border); border:1px solid var(--border); }
.dmx-mon-grid > i { position:relative; display:block; height:22px; background:var(--bg-deep); font:600 9px/22px var(--mono); font-style:normal; text-align:center; color:var(--text-faint); overflow:hidden; cursor:crosshair; }
.dmx-mon-grid > i > b { position:absolute; left:0; right:0; bottom:0; height:0; opacity:.55; pointer-events:none; }
.dmx-mon-grid > i > span { position:relative; pointer-events:none; }
.dmx-mon-grid > i.on { color:var(--text); }
.dmx-mon-grid > i.sel { box-shadow:inset 0 0 0 1px var(--accent); }
.dmx-mon-grid > i.hov { outline:1px solid var(--accent); outline-offset:-1px; }
`;

export function mount(el, ctx) {
  const { h, Empty, Banner } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx, { frames: true });
  const model = show.model;
  const sel = dmxSelection(ctx, show);

  const st = ctx.state.get();
  let only = st.universe ?? ALL;
  let grid = !!st.grid;
  let hover = null; // { universe, ch } (1-based channel)

  // ── header: universe · readout · spacer · grid view ──
  const picker = ctx.header.addSelect({
    title: t('monitor.universe'),
    onChange: (v) => {
      only = v === ALL ? ALL : Number(v);
      ctx.state.set({ universe: only });
      build();
    },
  });
  const readout = ctx.header.addText('', { mono: true, title: t('monitor.readout') });
  ctx.header.addSpacer();
  const gridBtn = ctx.header.addToggle({
    icon: 'grid',
    title: t('monitor.gridView'),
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
  const body = h('div', { class: 'dmx-mon' });
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), banner, errBanner, h('div', { class: 'sc-scroll' }, body)));

  /** Universe views: [{ u, cv? , cells?, last: Uint8Array }] */
  let views = [];
  let structure = '';

  const ownerOf = (u, ch) => show.maps().owner.get(u)?.[ch - 1] || 0;
  const pointAt = (u, ch, e) => {
    hover = ch ? { universe: u, ch } : null;
    if (e?.type === 'click' && ch) {
      const f = ownerOf(u, ch);
      if (f) e.shiftKey || e.metaKey || e.ctrlKey ? sel.toggleFixture(f, { add: true }) : sel.selectFixtures([f]);
    }
    showReadout();
    if (!grid) paint();
  };
  function showReadout() {
    if (!hover) return readout.set('');
    const { universe: u, ch } = hover;
    const v = show.wire(u)?.[ch - 1] ?? 0;
    const name = show.maps().names.get(u)?.[ch - 1];
    const f = ownerOf(u, ch);
    readout.set([`U${u}.${ch}`, name, `${v} (${Math.round((v / 255) * 100)}%)`, f ? `${f} ${nameOf(model, 'fixture', f)}` : t('monitor.unpatched')].filter(Boolean).join(' · '));
  }

  function build() {
    const all = show.universes();
    setOptions(picker, [{ value: ALL, label: t('monitor.all') }, ...all.map((u) => ({ value: String(u), label: `${u} · ${model.rec.universe.get(u)?.name ?? t('kinds.universe')}` }))]);
    picker.value = only === ALL || !all.includes(only) ? ALL : String(only);
    gridBtn.value = grid;
    const shown = only === ALL || !all.includes(only) ? all : [only];
    structure = JSON.stringify([shown, grid]);
    views = [];
    body.replaceChildren();
    if (!shown.length) {
      body.append(Empty(t('monitor.none'), t('monitor.noneHint')));
      return;
    }
    for (const u of shown) {
      const head = h('div', { class: 'dmx-mon-h' }, h('span', {}, `${t('kinds.universe')} ${u}`), h('span', { class: 'dmx-mono' }, model.rec.universe.get(u)?.name ?? ''));
      const v = { u, last: new Int16Array(512).fill(-1) };
      if (grid) {
        const g = h('div', { class: 'dmx-mon-grid' });
        v.cells = [];
        for (let i = 0; i < 512; i++) {
          const fill = h('b');
          const txt = h('span', {}, '');
          const c = h('i', { title: String(i + 1) }, fill, txt);
          c.dataset.ch = String(i + 1);
          v.cells.push({ c, fill, txt });
          g.append(c);
        }
        const at = (e) => Number(e.target.closest?.('i')?.dataset.ch) || 0;
        g.addEventListener('pointermove', (e) => {
          const ch = at(e);
          if (ch !== hover?.ch || u !== hover?.universe) {
            for (const x of body.querySelectorAll('.dmx-mon-grid > i.hov')) x.classList.remove('hov');
            v.cells[ch - 1]?.c.classList.add('hov');
            pointAt(u, ch, e);
          }
        });
        g.addEventListener('pointerleave', () => {
          v.cells[(hover?.ch ?? 0) - 1]?.c.classList.remove('hov');
          pointAt(u, 0);
        });
        g.addEventListener('click', (e) => pointAt(u, at(e), e));
        body.append(h('div', { class: 'dmx-mon-u' }, head, g));
      } else {
        const cv = h('canvas', { width: 1024, height: 84 });
        const at = (e) => {
          const r = cv.getBoundingClientRect();
          return Math.min(512, Math.max(1, Math.floor(((e.clientX - r.left) / r.width) * 512) + 1));
        };
        cv.addEventListener('pointermove', (e) => pointAt(u, at(e), e));
        cv.addEventListener('pointerleave', () => pointAt(u, 0));
        cv.addEventListener('click', (e) => pointAt(u, at(e), e));
        v.cv = cv;
        body.append(h('div', { class: 'dmx-mon-u' }, head, cv));
      }
      views.push(v);
    }
    sizeCanvases();
    paint(true);
  }

  const sizeCanvases = () => {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    for (const v of views) {
      if (!v.cv) continue;
      const w = Math.max(256, Math.round(v.cv.clientWidth * dpr)) || 1024;
      const hh = Math.round(84 * dpr);
      if (v.cv.width !== w) v.cv.width = w;
      if (v.cv.height !== hh) v.cv.height = hh;
    }
  };
  const ro = new ResizeObserver(() => {
    sizeCanvases();
    paint(true);
  });
  ro.observe(body);
  ctx.addDisposer?.(() => ro.disconnect());

  /** Selected fixtures' channel spans per universe: [{ from, to, strong }] */
  function marksOf(u) {
    const idx = show.index();
    const out = [];
    for (const id of sel.fixtures()) {
      const r = idx.rangeOf.get(id);
      if (r?.universe === u) out.push({ from: r.from, to: r.to, strong: true });
    }
    if (hover?.universe === u) {
      const f = ownerOf(u, hover.ch);
      const r = f ? idx.rangeOf.get(f) : null;
      if (r) out.push({ from: r.from, to: r.to });
    }
    return out;
  }

  function paint(force = false) {
    const maps = show.maps();
    for (const v of views) {
      const frame = show.wire(v.u);
      if (v.cv) {
        drawWire(v.cv, frame, maps.colors.get(v.u), marksOf(v.u));
        continue;
      }
      const colors = maps.colors.get(v.u);
      const selSet = new Set();
      for (const m of marksOf(v.u)) if (m.strong) for (let c = m.from; c <= m.to; c++) selSet.add(c - 1);
      for (let i = 0; i < 512; i++) {
        const val = frame ? frame[i] : 0;
        const cell = v.cells[i];
        if (force || v.last[i] !== val) {
          v.last[i] = val;
          cell.txt.textContent = val ? String(val) : '';
          cell.fill.style.height = `${(val / 255) * 100}%`;
          cell.fill.style.background = PALETTE[colors?.[i] ?? 0] ?? PALETTE[0];
          cell.c.classList.toggle('on', val > 0);
        }
        const s = selSet.has(i);
        if (cell.c.classList.contains('sel') !== s) cell.c.classList.toggle('sel', s);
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
    const shown = show.universes();
    const want = JSON.stringify([only === ALL || !shown.includes(only) ? shown : [only], grid]);
    if (want !== structure || change?.all || change?.kinds?.has('universe')) build();
    else paint(true);
  };
  show.on(render);
  sel.on(() => paint(true));
  ctx.backend.onChange(() => render());
  build();
  render();
}
