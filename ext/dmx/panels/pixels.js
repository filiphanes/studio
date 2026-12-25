/**
 * Pixels: fixtures as pixels of a picture. The picture of a channel or an input (`dmx.picture`, contributed by ext/playout)
 * with the areas of one map over it: an effect whose colors come from a picture. A box is what a fixture or a whole group
 * sees, cut into its cells, and the dot in a cell is its color as the lights get it, while the map runs. A box of a palette
 * (`tones`) has its tones in a strip instead, each as wide as its share of the box.
 *
 * Selected fixtures that are not in the map yet are placed one after another, a selected group at once: a click takes the
 * pixel under it, a drag the average of an area. ＋ spreads the selection, a group or one fixture across the picture. Boxes
 * are moved, stretched together and removed with the pointer or the keyboard, and written on release; the Inspector has the
 * numbers of all of them. A picked box picks its fixtures in the other panels and the other way round. Geometry is
 * lib/pixels.js.
 */
export const icon = 'crosshair'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { contributions, onExtensionsChange } from '@studio/extensions';
import { useShow } from '../lib/store.js';
import { list, nameOf, nextId, recordKey } from '../lib/model.js';
import { PIXELS_MAX, areaAt, areasOf, boundsOf, cellsFor, countOf, cutOf, fixturesOf, frameOf, freeFor, hit, isMap, move, newMap, resize, stretch, takenBy, within, withTargets } from '../lib/pixels.js';
import { dmxSelection, injectStyles, label, patchRecord, pickAreas, pixelItems, pixelTargets, putRecord, setOptions, targetLabel } from '../lib/ui.js';

const CSS = `
.dmx-px { position:relative; flex:1; min-height:0; overflow:hidden; background:var(--bg-deep); }
.dmx-px-picture, .dmx-px-picture > *, .dmx-px > canvas { position:absolute; inset:0; width:100%; height:100%; }
.dmx-px > canvas { display:block; touch-action:none; -webkit-user-select:none; user-select:none; }
.dmx-px > canvas:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.dmx-px-at { position:absolute; left:0; bottom:0; max-width:100%; box-sizing:border-box; padding:3px 6px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:11px/1.4 var(--mono); color:var(--text); background:var(--panel); pointer-events:none; }
.dmx-px-at:empty { display:none; }
.dmx-px .sc-empty { position:absolute; inset:0; background:var(--bg-deep); }
.dmx-px [hidden] { display:none; }
`;

const HANDLES = { nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5], se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5] };
const DRAG_PX = 4;
/** Arrow keys: a step of the picture, with Shift ten. */
const STEP = 0.002;
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

export function mount(el, ctx) {
  const { h, Empty, Banner } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx, { frames: true });
  const model = show.model;
  const sel = dmxSelection(ctx, show);
  let map = null; // the effect shown, { id, …record }, or null
  let draft = null; // the areas while they are changed here, until the record has them: { areas, key }
  let picked = new Set(); // numbers of areas
  let drag = null; // { kind, from, … }
  let ratio = 16 / 9;
  let sources = [];
  let rgb = null; // the frame drawn last
  let gone = false;
  const tellSource = new Set();

  const areas = () => draft?.areas ?? areasOf(map);
  /** The map as it is on the screen. */
  const shown = () => map && { ...map, colors: { ...map.colors, areas: areas() } };
  const maps = () => list(model, 'effect').filter(isMap);
  const running = () => !!map && (model.live.effectLevel.get(map.id) ?? 0) > 0;
  /** The selected fixtures with a color that the map does not have yet, or their group: the next click or drag places the first. */
  const waiting = () => {
    if (sel.current().areas?.length) return []; // they are the fixtures of a picked area
    const free = map ? freeFor(model, shown(), pixelTargets(show, sel)) : [];
    const inside = free[0]?.group ? fixturesOf(model, free[0]).map((fixture) => ({ fixture })) : null;
    return inside && !freeFor(model, shown(), inside).length ? [] : free;
  };
  const counted = new Map(); // what cellsFor says, until the next render
  const cells = (a) => {
    const key = a.group ? `group ${a.group}` : a.fixture;
    if (!counted.has(key)) counted.set(key, cellsFor(model, shown(), a));
    return counted.get(key);
  };

  // ── header: map · source · spacer · start · ＋ ──
  const mapSelect = ctx.header.addSelect({ title: t('pixels.map'), onChange: (id) => pick([], Number(id)) });
  const sourceSelect = ctx.header.addSelect({ title: t('schemas.colors.source'), onChange: (source) => write({ source }) });
  ctx.header.addSpacer();
  const run = ctx.header.addButton({ icon: 'play', title: t('effects.start'), onClick: () => map && ctx.kv.write(`dmx/effect/${map.id}/level`, running() ? 0 : 1, { latest: true }) });
  ctx.header.addButton({ icon: 'plus', title: t('pixels.add'), onClick: (e, b) => addMenu(b.el, e) });

  const banner = Banner({ level: 'warn', hidden: true }, t('common.outputDown'));
  const picture = h('div', { class: 'dmx-px-picture' });
  const canvas = h('canvas', { tabindex: '0', role: 'application', 'aria-label': t('pixels.canvas'), 'aria-roledescription': t('pixels.role') });
  const none = Empty(t('pixels.empty'), t('pixels.emptyHint'));
  const readout = h('div', { class: 'dmx-px-at', role: 'status' });
  const wrap = h('div', { class: 'dmx-px' }, picture, canvas, readout, none);
  ctx.container.dataset.arrows = ''; // they nudge the areas: ← is not BACK here
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), banner, wrap));
  const css = getComputedStyle(el);
  const color = { on: css.getPropertyValue('--accent').trim() || 'white', font: css.getPropertyValue('--mono').trim() || 'monospace' };

  // ── the picture ──
  let view = null;
  let shownSource = null;
  function mountPicture() {
    const entry = contributions('dmx.picture').find((e) => typeof e.module === 'string');
    const key = entry ? `${entry.extension}/${entry.module}` : '';
    if (view?.key === key) return;
    view?.dispose();
    tellSource.clear();
    picture.replaceChildren();
    view = { key, dispose() {} };
    if (!entry) return;
    const nested = ctx.mountView(picture, entry, {
      follow(fn) {
        tellSource.add(fn);
        fn(shownSource);
      },
      onSources(next) {
        sources = next;
        syncHeader();
      },
      onAspect(next) {
        ratio = next;
        draw();
      },
    });
    nested.ready.catch((err) => ctx.reportError(err));
    view.dispose = nested.dispose;
  }
  ctx.addDisposer(onExtensionsChange(mountPicture));
  ctx.addDisposer(() => view?.dispose());

  function follow() {
    const next = map?.colors.source || null;
    if (next === shownSource) return;
    shownSource = next;
    for (const fn of tellSource) fn(next);
  }

  // ── writes ──
  const write = (patch, rows = null) => map && patchRecord(ctx, recordKey('effect', map.id), { ...(rows ? { rows } : {}), colors: { ...map.colors, ...patch } });

  /** The areas as they are now go to the record, with other `rows` when they need them; they stay on screen until it has them, or refused them. */
  async function commit(next = areas(), rows = null) {
    if (countOf(next, map?.colors.tones) > PIXELS_MAX) {
      draft = null;
      ctx.toast(t('pixels.tooMany', { n: PIXELS_MAX }), 'warn');
      return render();
    }
    const mine = (draft = { areas: next, key: JSON.stringify(next) });
    render();
    const ok = await write({ areas: next }, rows);
    if (!ok) settle(mine);
    else setTimeout(settle, 500, mine);
  }
  /** Show the record again, if `mine` is still what is shown. */
  function settle(mine) {
    if (gone || draft !== mine) return;
    draft = null;
    render();
  }
  const commitSoon = ctx.ui.debounce(() => commit(), 250);
  /** Show a change that is not written yet. */
  function change(next) {
    draft = { areas: next, key: null };
    draw();
  }

  /** A new map with these targets across the picture, or an empty one. */
  function create(targets = []) {
    const effect = newMap(model, targets.length ? targets : list(model, 'fixture').map((f) => ({ fixture: f.id })), { source: map?.colors.source || sources[0]?.value || 'main' });
    if (!effect) return ctx.toast(t('pixels.noColors'), 'warn');
    if (!targets.length) effect.colors.areas = [];
    const id = nextId(model, 'effect');
    ctx.state.set({ effect: id });
    putRecord(ctx, recordKey('effect', id), { name: `${t('panels.pixels')} ${id}`, ...effect });
    sel.pick('effect', id);
  }

  function add(targets) {
    const { map: next, at } = withTargets(model, shown(), targets);
    commit(areasOf(next), next.rows === map.rows ? null : next.rows);
    pick(at);
  }

  function addMenu(anchor, e) {
    const items = pixelItems(ctx, show, sel, shown(), map ? add : create);
    ctx.ui.openMenu(anchor, [{ icon: 'plus', label: t('pixels.new'), onClick: () => create() }, '-', ...items], { fromKeyboard: e?.detail === 0, search: items.length > 12 });
  }

  function remove() {
    if (!picked.size) return;
    commitSoon.cancel();
    const next = areas().filter((_, i) => !picked.has(i));
    pick([]);
    commit(next);
  }

  // ── selection: areas here, their fixtures in the other panels ──
  function pick(numbers, id = map?.id) {
    if (id == null) return;
    const own = areasOf(model.rec.effect.get(id));
    const now = id === map?.id ? areas() : own;
    picked = new Set(numbers);
    pickAreas(ctx, show, id, now, [...picked]);
  }
  function readSelection() {
    const cur = sel.current();
    if (cur.kind === 'dmx.effect' && cur.id !== map?.id && isMap(model.rec.effect.get(cur.id))) ctx.state.set({ effect: cur.id });
    render();
  }
  function readPicked() {
    const cur = sel.current();
    const now = areas();
    if (cur.kind === 'dmx.effect' && cur.id === map?.id) picked = new Set((cur.areas ?? []).filter((i) => now[i]));
    else {
      const ids = new Set(sel.fixtures());
      const has = (a) => ((own) => own.length && own.every((id) => ids.has(id)))(fixturesOf(model, a));
      picked = new Set(now.flatMap((a, i) => ((cur.kind === 'dmx.group' && a.group === cur.id) || has(a) ? [i] : [])));
    }
  }

  // ── drawing ──
  /** Where the picture is in the canvas, in CSS pixels. */
  function frame() {
    const { clientWidth: w, clientHeight: hh } = canvas;
    const width = Math.min(w, hh * ratio);
    const height = width / ratio;
    return { x: (w - width) / 2, y: (hh - height) / 2, width, height };
  }

  function draw() {
    const g = canvas.getContext('2d');
    const dpr = devicePixelRatio || 1;
    const [w, hh] = [Math.round(canvas.clientWidth * dpr), Math.round(canvas.clientHeight * dpr)];
    if (canvas.width !== w || canvas.height !== hh) Object.assign(canvas, { width: w, height: hh });
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, hh);
    if (!map) return;
    const f = frame();
    const box = (a) => [f.x + a.x * f.width, f.y + a.y * f.height, a.width * f.width, a.height * f.height];
    /** A line that shows on any picture: dark under light. */
    const line = (path, style) => {
      g.beginPath();
      path();
      g.lineWidth = 3;
      g.strokeStyle = 'rgba(0,0,0,.55)';
      g.stroke();
      g.lineWidth = 1;
      g.strokeStyle = style;
      g.stroke();
    };
    const now = cutOf(areas(), cells);
    const { tones } = map.colors;
    const { starts, length } = frameOf(now, tones);
    rgb = show.colors(map.id);
    const lit = rgb?.length === length ? rgb : null; // a frame of the areas before the change has other cells
    const paint = (at) => (lit ? `rgb(${lit[at]},${lit[at + 1]},${lit[at + 2]})` : null);
    now.forEach((a, i) => {
      const [x, y, bw, bh] = box(a);
      const style = picked.has(i) ? color.on : 'white';
      if (!a.width && !a.height) {
        line(() => g.arc(x, y, 6, 0, 2 * Math.PI), style);
        g.fillStyle = paint(starts[i]) ?? 'transparent';
        g.fill();
        return;
      }
      const [cw, ch] = [bw / a.columns, bh / a.rows];
      line(() => {
        g.rect(x, y, bw, bh);
        if (cw >= 5 && !tones) for (let c = 1; c < a.columns; c++) g.moveTo(x + c * cw, y), g.lineTo(x + c * cw, y + bh);
        if (ch >= 5 && !tones) for (let r = 1; r < a.rows; r++) g.moveTo(x, y + r * ch), g.lineTo(x + bw, y + r * ch);
      }, style);
      if (lit && tones) {
        const shares = Array.from({ length: tones }, (_, k) => lit[starts[i] + 4 * k + 3]);
        const all = shares.reduce((n, share) => n + share, 0) || 1;
        const strip = Math.min(18, bh / 3);
        let left = x + 1;
        shares.forEach((share, k) => {
          const wide = ((bw - 2) * share) / all;
          g.fillStyle = paint(starts[i] + 4 * k);
          g.fillRect(left, y + bh - 1 - strip, wide, strip);
          left += wide;
        });
      }
      const r = tones ? 0 : Math.min(8, cw * 0.3, ch * 0.3);
      if (lit && r >= 0.5) {
        for (let k = 0; k < a.columns * a.rows; k++) {
          const [cx, cy] = [x + ((k % a.columns) + 0.5) * cw, y + (Math.floor(k / a.columns) + 0.5) * ch];
          g.beginPath();
          g.arc(cx, cy, r, 0, 2 * Math.PI);
          if (r >= 3) {
            g.lineWidth = 2;
            g.strokeStyle = 'rgba(0,0,0,.55)';
            g.stroke();
          }
          g.fillStyle = paint(starts[i] + 3 * k);
          g.fill();
        }
      }
      if (bw >= 18 && bh >= 14) {
        g.font = `10px ${color.font}`;
        const turned = a.reverse ? ' ◂' : '';
        const name = `${a.group ? targetLabel(model, a) : a.fixture}${turned}`;
        const text = a.group && g.measureText(name).width + 6 > bw ? `${a.group}${turned}` : name;
        g.fillStyle = picked.has(i) ? color.on : 'rgba(0,0,0,.65)';
        g.fillRect(x, y, g.measureText(text).width + 6, 13);
        g.fillStyle = 'white';
        g.fillText(text, x + 3, y + 10);
      }
    });
    const b = drag?.kind === 'place' || drag?.kind === 'marquee' ? null : handleBox();
    if (b) {
      const [x, y, bw, bh] = box(b);
      if (picked.size > 1) line(() => g.rect(x - 4, y - 4, bw + 8, bh + 8), color.on);
      g.fillStyle = color.on;
      for (const [hx, hy] of handles(b).map((k) => HANDLES[k])) g.fillRect(x + hx * bw - 3, y + hy * bh - 3, 7, 7);
    }
    if (drag?.moved && (drag.kind === 'place' || drag.kind === 'marquee')) {
      const [[ax, ay], [bx, by]] = [drag.from, drag.to];
      line(() => g.rect(f.x + Math.min(ax, bx) * f.width, f.y + Math.min(ay, by) * f.height, Math.abs(ax - bx) * f.width, Math.abs(ay - by) * f.height), color.on);
    }
  }

  /** The handles that fit: a small box has one, so that the rest of it can be grabbed to move it. */
  function handles(b) {
    const f = frame();
    return Math.min(b.width * f.width, b.height * f.height) < 24 ? ['se'] : Object.keys(HANDLES);
  }

  /** What the handles stretch: the box around the picked areas, unless they are pixels only. */
  function handleBox() {
    const b = boundsOf(areas(), picked);
    return b && (b.width || b.height) ? b : null;
  }

  function say() {
    const next = waiting()[0];
    const [one] = picked;
    const a = one == null ? null : cutOf(areas(), cells)[one];
    if (next) readout.textContent = t('pixels.place', { fixture: targetLabel(model, next) });
    else if (picked.size > 1) readout.textContent = t('pixels.picked', { n: picked.size });
    else if (!a) readout.textContent = '';
    else {
      const name = a.group ? `${t('schemas.group')} ${a.group} ${nameOf(model, 'group', a.group)}` : `${a.fixture} ${nameOf(model, 'fixture', a.fixture)}`;
      readout.textContent = `${name} · ${map.colors.tones ? t('pixels.tones', { n: map.colors.tones }) : a.width || a.height ? `${a.columns} × ${a.rows}` : t('pixels.pixel')}`;
    }
  }

  // ── pointer ──
  /** A pointer in fractions of the picture (outside it too). */
  const at = (e) => {
    const [r, f] = [canvas.getBoundingClientRect(), frame()];
    return [(e.clientX - r.left - f.x) / f.width, (e.clientY - r.top - f.y) / f.height];
  };
  const slack = (px) => {
    const f = frame();
    return [px / f.width, px / f.height];
  };
  function handleAt([x, y], px) {
    const b = handleBox();
    if (!b) return null;
    const [sx, sy] = slack(px);
    return handles(b).find((k) => Math.abs(b.x + HANDLES[k][0] * b.width - x) <= sx && Math.abs(b.y + HANDLES[k][1] * b.height - y) <= sy) ?? null;
  }
  const reach = (e) => (e.pointerType === 'mouse' ? 6 : 14);
  const adds = (e) => e.shiftKey || e.metaKey || e.ctrlKey;

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !map || (e.ctrlKey && navigator.platform.startsWith('Mac'))) return; // Ctrl+click is a Mac's right click
    canvas.focus({ focusVisible: false });
    canvas.setPointerCapture(e.pointerId);
    commitSoon.cancel();
    const from = at(e);
    const base = areas();
    const handle = handleAt(from, reach(e));
    const over = hit(base, ...from, slack(reach(e)));
    // Esc clears the programmer (`dmx.release`) in every panel of the lights: here it takes a drag back while there is one.
    drag = { from, to: from, base, x: e.clientX, y: e.clientY, moved: false, before: draft, done: ctx.commands.handle('dmx.release', cancel) };
    if (handle) Object.assign(drag, { kind: 'resize', handle, box: boundsOf(base, picked) });
    else if (over >= 0) {
      Object.assign(drag, { kind: 'move', over, was: picked.has(over) });
      if (adds(e)) pick(drag.was ? [...picked].filter((i) => i !== over) : [...picked, over]);
      else if (!drag.was) pick([over]);
    } else Object.assign(drag, waiting().length ? { kind: 'place' } : { kind: 'marquee', keep: adds(e) ? [...picked] : [] });
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) {
      const p = at(e);
      const handle = map && handleAt(p, reach(e));
      canvas.style.cursor = handle ? `${handle}-resize` : hit(areas(), ...p, slack(reach(e))) >= 0 ? 'move' : waiting().length ? 'crosshair' : '';
      return;
    }
    drag.to = at(e);
    drag.moved ||= Math.hypot(e.clientX - drag.x, e.clientY - drag.y) >= DRAG_PX;
    if (!drag.moved) return;
    const [dx, dy] = [drag.to[0] - drag.from[0], drag.to[1] - drag.from[1]];
    if (drag.kind === 'move') change(move(drag.base, picked, dx, dy));
    else if (drag.kind === 'resize') change(resize(drag.base, picked, stretch(drag.box, drag.handle, dx, dy)));
    else draw();
  });
  canvas.addEventListener('pointerup', (e) => {
    const d = drag;
    if (!d) return;
    d.done();
    drag = null;
    if (d.kind === 'place') {
      const [to] = waiting();
      const inside = d.from.every((v) => v >= 0 && v <= 1);
      if (to && (d.moved || inside)) {
        const gone = new Set(takenBy(model, d.base, to));
        const { rows } = withTargets(model, shown(), [to]).map;
        commit([...d.base.filter((_, i) => !gone.has(i)), areaAt(to, d.from, d.moved ? d.to : d.from, ratio)], rows === map.rows ? null : rows);
      }
    } else if (d.kind === 'marquee') pick([...new Set([...d.keep, ...(d.moved ? within(d.base, d.from, d.to) : [])])]);
    else if (d.moved) commit();
    else if (d.kind === 'move' && d.was && !adds(e)) pick([d.over]);
    draw();
  });
  /** Back to how it was before the drag. */
  function cancel() {
    if (!drag) return;
    drag.done();
    draft = drag.before;
    drag = null;
    draw();
  }
  canvas.addEventListener('pointercancel', cancel);

  // ── keyboard and menu ──
  canvas.addEventListener('keydown', (e) => {
    if (!map) return;
    const n = areas().length;
    const step = (d) => n && pick([(((picked.size ? [...picked].at(-1) : d > 0 ? -1 : 0) + d + n) % n)]);
    const nudge = ([x, y]) => {
      const by = STEP * (e.shiftKey ? 10 : 1);
      change(move(areas(), picked, x * by, y * by));
      commitSoon();
    };
    const mod = e.ctrlKey || e.metaKey;
    const act = mod
      ? { a: () => pick([...areas().keys()]) }[e.key]
      : e.altKey
        ? null
        : ({ PageDown: () => step(1), PageUp: () => step(-1), Delete: remove, Backspace: remove }[e.key] ?? (ARROWS[e.key] && (() => (picked.size ? nudge(ARROWS[e.key]) : step(1)))));
    if (!act) return;
    e.preventDefault();
    e.stopPropagation();
    act();
  });

  /** The picked areas with `fn(area)` merged in. */
  const set = (fn) => commit(areas().map((a, i) => (picked.has(i) ? { ...a, ...fn(a) } : a)));
  ctx.ui.contextMenu(canvas, (e) => {
    if (!map) return [];
    cancel(); // a long press began one
    if (e.clientX || e.clientY) {
      const over = hit(areas(), ...at(e), slack(8));
      if (over >= 0 && !picked.has(over)) pick([over]);
    }
    if (!picked.size) return [];
    const chosen = cutOf(areas(), cells).filter((_, i) => picked.has(i));
    const every = (test) => chosen.every(test);
    /** 0 columns or rows: a cell for each color. */
    const shape = (key, columns, rows) => ({ label: t(`pixels.${key}`), active: every((a) => a.columns === (columns || cells(a) || 1) && a.rows === (rows || cells(a) || 1)), onClick: () => set(() => ({ columns, rows })) });
    return [
      ...(map.colors.tones ? [] : [{ group: t('pixels.cells') }, shape('single', 1, 1), ...(chosen.some((a) => cells(a) > 1) ? [shape('row', 0, 1), shape('down', 1, 0)] : []), '-']),
      { label: t('schemas.colors.reverse'), title: t('schemas.colors.reverse.description'), active: every((a) => a.reverse), onClick: () => set(() => ({ reverse: !every((a) => a.reverse) })) },
      { icon: 'trash', label: t('pixels.remove'), hint: 'Del', confirm: true, onClick: remove },
    ];
  });

  // ── render ──
  function syncHeader() {
    const all = maps();
    setOptions(mapSelect, all.map((e) => ({ value: String(e.id), label: label(model, 'effect', e.id) })));
    mapSelect.el.hidden = all.length < 2;
    if (map) mapSelect.value = String(map.id);
    const source = map?.colors.source;
    setOptions(sourceSelect, source == null || sources.some((s) => s.value === source) ? sources : [{ value: source, label: source ? `${source} ?` : t('schemas.colors.source.typed') }, ...sources]);
    sourceSelect.el.hidden = !map;
    if (map) sourceSelect.value = source;
    run.setDisabled(!map);
    run.setIcon(running() ? 'stop' : 'play');
    run.setTitle(t(running() ? 'effects.stop' : 'effects.start'));
    run.setActive(running());
  }
  function render() {
    banner.hidden = ctx.backend.online;
    const all = maps();
    const id = ctx.state.get().effect;
    map = all.find((e) => e.id === id) ?? all[0] ?? null;
    if (draft?.key && draft.key === JSON.stringify(areasOf(map))) draft = null;
    counted.clear();
    none.hidden = !!map;
    if (!drag) readPicked();
    syncHeader();
    follow();
    say();
    draw();
  }

  const ro = new ResizeObserver(draw);
  ro.observe(canvas);
  ctx.addDisposer(() => {
    gone = true;
    ro.disconnect();
    commitSoon.cancel();
    if (draft && !draft.key && !drag) write({ areas: draft.areas }); // the last step of the arrow keys
  });
  show.onFrame(() => {
    if (map && show.colors(map.id) !== rgb) draw();
  });
  show.on((c) => {
    if (c.all || c.structural || ['effect', 'group', 'fixture', 'fixture-type', 'channel-type'].some((k) => c.kinds.has(k))) render();
  });
  sel.on(readSelection);
  ctx.backend.onChange(() => (banner.hidden = ctx.backend.online));
  render();
  mountPicture();
}
