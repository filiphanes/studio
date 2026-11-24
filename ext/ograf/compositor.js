/**
 * OGraf Compositor panel (./OgrafCompositor): edit the composition like OBS's transform tool.
 *
 * A live preview of the renderer (renderer.html?preview=1, scaled to fit) with a box per source on top:
 *   drag            move (snaps to canvas edges and centre and to other sources; hold Ctrl to disable)
 *   handles         resize; corners keep the aspect ratio (hold Shift to resize freely)
 *   Alt + handle    crop that edge (the content keeps its scale)
 *   top handle      rotate around the centre (hold Shift for 15° steps)
 *   arrow keys      nudge 1 px (Shift: 10 px) · Esc deselects · right-click: fit, center, order, hide
 * Click selects the topmost source under the pointer (shared with Sources and Inspector).
 */
import { openMenu } from '@studio/layout-engine';
import { draggedGraphic, hasGraphicDrop, ograf, sourcesOf, selection, RENDERER_PAGE } from './common.js';

const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { div, iframe, span } = van.tags;
  const O = ograf(ctx);
  const saved = ctx.state.get();
  let snap = saved.snap !== false;
  let safe = !!saved.safe;

  let state = null;
  let W = 1920;
  let H = 1080;
  let s = 0.3; // canvas → screen scale
  let drag = null; // { id, mode, handle, start: { px, py, t }, last }
  const boxes = new Map(); // instanceId → box element

  const frame = iframe({ title: t('compositor.preview'), tabindex: '-1' });
  const overlay = div({ class: 'og-overlay' });
  const canvas = div({ class: 'og-canvas' }, frame, overlay);
  const dims = div({ class: 'og-dims' });
  const comp = div({ class: 'og-comp', tabindex: '0', 'aria-label': t('compositor.title') }, canvas, dims);

  // ── layout ──
  const fit = () => {
    const cw = comp.clientWidth;
    const ch = comp.clientHeight;
    if (!cw || !ch) return;
    s = Math.max(0.02, Math.min((cw - 24) / W, (ch - 24) / H));
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    canvas.style.transform = `translate(${(cw - W * s) / 2}px, ${(ch - H * s) / 2}px) scale(${s})`;
    canvas.style.setProperty('--s', String(s));
    dims.textContent = `${W}×${H} · ${Math.round(s * 100)}%`;
  };
  const ro = new ResizeObserver(fit);
  ro.observe(comp);

  const setPreview = (rid) => {
    const src = `${RENDERER_PAGE}?renderer=${encodeURIComponent(rid)}&preview=1`;
    if (frame.getAttribute('src') !== src) frame.setAttribute('src', src);
  };

  // ── boxes ──
  const sourceById = (id) => sourcesOf(state).find((l) => l.instanceId === id);
  const tOf = (l) => ({ x: 0, y: 0, w: W, h: H, rotation: 0, opacity: 1, ...(l.transform ?? {}), crop: { l: 0, t: 0, r: 0, b: 0, ...(l.transform?.crop ?? {}) } });
  function place(box, tr, z) {
    box.style.left = `${tr.x}px`;
    box.style.top = `${tr.y}px`;
    box.style.width = `${tr.w}px`;
    box.style.height = `${tr.h}px`;
    box.style.transform = tr.rotation ? `rotate(${tr.rotation}deg)` : '';
    if (z != null) box.style.zIndex = String(z);
  }
  function makeBox(l) {
    const box = div({ class: 'og-box', 'data-id': l.instanceId }, span({ class: 'og-tag' }), div({ class: 'og-rotline' }), div({ class: 'og-h', 'data-h': 'rot', title: t('compositor.rotate') }), HANDLES.map((h) => div({ class: 'og-h', 'data-h': h })));
    overlay.append(box);
    boxes.set(l.instanceId, box);
    return box;
  }
  function renderBoxes() {
    const sources = sourcesOf(state);
    const wanted = new Set(sources.map((l) => l.instanceId));
    for (const [id, box] of boxes) if (!wanted.has(id)) (box.remove(), boxes.delete(id));
    const selId = selection.get().instanceId;
    for (const l of sources) {
      const box = boxes.get(l.instanceId) ?? makeBox(l);
      box.classList.toggle('sel', l.instanceId === selId);
      box.classList.toggle('hidden', l.visible === false);
      box.querySelector('.og-tag').textContent = `${l.layer} · ${l.label ?? l.name}`;
      if (drag?.id !== l.instanceId) place(box, tOf(l), l.layer);
    }
    renderSafe();
  }
  function renderSafe() {
    overlay.querySelectorAll('.og-safe').forEach((x) => x.remove());
    if (!safe) return;
    for (const pct of [0.9, 0.95]) overlay.append(div({ class: 'og-safe', style: `left:${(W * (1 - pct)) / 2}px;top:${(H * (1 - pct)) / 2}px;width:${W * pct}px;height:${H * pct}px` }));
  }

  // ── guides ──
  const guides = [];
  const clearGuides = () => guides.splice(0).forEach((g) => g.remove());
  const guide = (vertical, pos) => {
    const g = div({ class: 'og-guide', style: vertical ? `left:${pos}px;top:0;width:calc(1px / var(--s));height:${H}px` : `top:${pos}px;left:0;height:calc(1px / var(--s));width:${W}px` });
    overlay.append(g);
    guides.push(g);
  };
  /** Snap candidate positions (edges/centre) of the moving box to canvas and other layers. */
  function snapAxis(cands, axis, excludeId) {
    const size = axis === 'x' ? W : H;
    const targets = [0, size / 2, size];
    for (const l of sourcesOf(state)) {
      if (l.instanceId === excludeId || l.visible === false) continue;
      const tr = tOf(l);
      if (tr.rotation) continue;
      const a = axis === 'x' ? tr.x : tr.y;
      const len = axis === 'x' ? tr.w : tr.h;
      targets.push(a, a + len / 2, a + len);
    }
    const th = 8 / s;
    let best = null;
    for (const c of cands) for (const tg of targets) if (Math.abs(tg - c.v) <= th && (!best || Math.abs(tg - c.v) < Math.abs(best.d))) best = { d: tg - c.v, at: tg, key: c.key };
    return best;
  }

  // ── pointer interaction ──
  const toCanvas = (e) => {
    const r = canvas.getBoundingClientRect();
    return { px: (e.clientX - r.left) / s, py: (e.clientY - r.top) / s };
  };
  const send = ctx.ui.throttle((id, tr) => {
    const l = sourceById(id);
    if (l) O.run('transform', { renderer: channel, graphicInstanceId: id, key: l.key, layer: l.layer, transform: tr });
  }, 33);

  // ── drop a graphic from the Browser: add it as a new source ──
  const acceptGraphicDrag = (e) => hasGraphicDrop(e);
  overlay.addEventListener('dragover', (e) => {
    if (!acceptGraphicDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    overlay.classList.add('dropping');
  });
  overlay.addEventListener('dragleave', () => overlay.classList.remove('dropping'));
  overlay.addEventListener('drop', (e) => {
    const spec = draggedGraphic(e);
    overlay.classList.remove('dropping');
    if (!spec || !state) return;
    e.preventDefault();
    // Dropping on a box replaces that source in place; empty canvas adds a source on a new layer.
    const target = sourceById(e.target.closest('.og-box')?.dataset.id);
    const sel = target ? { graphicInstanceId: target.instanceId, key: target.key, layer: target.layer } : { layer: O.nextLayer(state) };
    O.run('load', {
      renderer: channel,
      graphicId: spec.graphic,
      ...(spec.data ? { data: spec.data } : {}),
      ...(spec.label ? { label: spec.label } : {}),
      ...sel,
    })
      .then((res) => res && selection.set({ instanceId: res.graphicInstanceId, graphicId: spec.graphic, renderer: channel }))
      .catch((err) => O.fail(err));
  });

  overlay.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    comp.focus({ preventScroll: true });
    const box = e.target.closest('.og-box');
    if (!box) return selection.set({ instanceId: null, graphicId: null });
    const l = sourceById(box.dataset.id);
    if (!l) return;
    if (selection.get().instanceId !== l.instanceId) selection.set({ instanceId: l.instanceId, graphicId: l.graphicId, renderer: channel });
    const h = e.target.dataset.h;
    drag = { id: l.instanceId, handle: h, mode: !h ? 'move' : h === 'rot' ? 'rotate' : e.altKey ? 'crop' : 'resize', start: { ...toCanvas(e), t: tOf(l) }, last: null };
    overlay.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  overlay.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const { px, py } = toCanvas(e);
    const st = drag.start.t;
    let tr = { ...st, crop: { ...st.crop } };
    const dx = px - drag.start.px;
    const dy = py - drag.start.py;
    clearGuides();
    if (drag.mode === 'move') {
      tr.x = st.x + dx;
      tr.y = st.y + dy;
      if (snap && !e.ctrlKey && !st.rotation) {
        const sx = snapAxis([{ v: tr.x, key: 0 }, { v: tr.x + tr.w / 2, key: 1 }, { v: tr.x + tr.w, key: 2 }], 'x', drag.id);
        const sy = snapAxis([{ v: tr.y, key: 0 }, { v: tr.y + tr.h / 2, key: 1 }, { v: tr.y + tr.h, key: 2 }], 'y', drag.id);
        if (sx) (tr.x += sx.d), guide(true, sx.at);
        if (sy) (tr.y += sy.d), guide(false, sy.at);
      }
      if (e.shiftKey) Math.abs(dx) > Math.abs(dy) ? (tr.y = st.y) : (tr.x = st.x); // constrain to one axis
    } else if (drag.mode === 'rotate') {
      const cx = st.x + st.w / 2;
      const cy = st.y + st.h / 2;
      let deg = (Math.atan2(py - cy, px - cx) * 180) / Math.PI + 90;
      if (e.shiftKey) deg = Math.round(deg / 15) * 15;
      deg = ((deg + 540) % 360) - 180;
      tr.rotation = Math.round(deg * 10) / 10;
    } else tr = resize(st, drag.handle, dx, dy, { crop: drag.mode === 'crop', free: e.shiftKey, snapOn: snap && !e.ctrlKey });
    tr.x = Math.round(tr.x * 10) / 10;
    tr.y = Math.round(tr.y * 10) / 10;
    tr.w = Math.round(tr.w * 10) / 10;
    tr.h = Math.round(tr.h * 10) / 10;
    drag.last = tr;
    place(boxes.get(drag.id), tr);
    send(drag.id, tr);
  });
  const endDrag = () => {
    if (!drag) return;
    if (drag.last) O.run('transform', { renderer: channel, graphicInstanceId: drag.id, key: sourceById(drag.id)?.key, layer: sourceById(drag.id)?.layer, transform: drag.last });
    drag = null;
    clearGuides();
  };
  overlay.addEventListener('pointerup', endDrag);
  overlay.addEventListener('pointercancel', endDrag);
  overlay.addEventListener('lostpointercapture', endDrag);

  /** Resize or crop in the box's own (rotated) frame, keeping the opposite edge/corner in place. */
  function resize(st, h, dx, dy, { crop, free, snapOn }) {
    const th = (st.rotation * Math.PI) / 180;
    const cos = Math.cos(th);
    const sin = Math.sin(th);
    const lx = dx * cos + dy * sin; // canvas delta → local delta
    const ly = -dx * sin + dy * cos;
    let left = -st.w / 2;
    let right = st.w / 2;
    let top = -st.h / 2;
    let bottom = st.h / 2;
    if (h.includes('e')) right += lx;
    if (h.includes('w')) left += lx;
    if (h.includes('s')) bottom += ly;
    if (h.includes('n')) top += ly;
    const tr = { ...st, crop: { ...st.crop } };
    // snapping of the moving edges (unrotated boxes only)
    if (snapOn && !st.rotation && !crop) {
      const cx0 = st.x + st.w / 2;
      const cy0 = st.y + st.h / 2;
      if (h.includes('e') || h.includes('w')) {
        const edge = h.includes('e') ? 'r' : 'l';
        const v = cx0 + (edge === 'r' ? right : left);
        const sn = snapAxis([{ v, key: edge }], 'x', drag.id);
        if (sn) (edge === 'r' ? (right += sn.d) : (left += sn.d)), guide(true, sn.at);
      }
      if (h.includes('n') || h.includes('s')) {
        const edge = h.includes('s') ? 'b' : 't';
        const v = cy0 + (edge === 'b' ? bottom : top);
        const sn = snapAxis([{ v, key: edge }], 'y', drag.id);
        if (sn) (edge === 'b' ? (bottom += sn.d) : (top += sn.d)), guide(false, sn.at);
      }
    }
    let w = right - left;
    let hh = bottom - top;
    if (crop) {
      // the content keeps its scale: trimmed box size ↔ crop of the source
      const sx = st.w / Math.max(1, W - st.crop.l - st.crop.r);
      const sy = st.h / Math.max(1, H - st.crop.t - st.crop.b);
      if (h.includes('e')) tr.crop.r = Math.max(0, st.crop.r - (right - st.w / 2) / sx);
      if (h.includes('w')) tr.crop.l = Math.max(0, st.crop.l + (left + st.w / 2) / sx);
      if (h.includes('s')) tr.crop.b = Math.max(0, st.crop.b - (bottom - st.h / 2) / sy);
      if (h.includes('n')) tr.crop.t = Math.max(0, st.crop.t + (top + st.h / 2) / sy);
      for (const k of ['l', 't', 'r', 'b']) tr.crop[k] = Math.round(tr.crop[k]);
      w = Math.max(1, W - tr.crop.l - tr.crop.r) * sx;
      hh = Math.max(1, H - tr.crop.t - tr.crop.b) * sy;
      if (h.includes('w')) left = right - w;
      else right = left + w;
      if (h.includes('n')) top = bottom - hh;
      else bottom = top + hh;
    } else if (h.length === 2 && !free) {
      // corners keep the aspect ratio
      const aspect = st.w / st.h;
      if (Math.abs(w / st.w - 1) > Math.abs(hh / st.h - 1)) hh = w / aspect;
      else w = hh * aspect;
      if (h.includes('w')) left = right - w;
      else right = left + w;
      if (h.includes('n')) top = bottom - hh;
      else bottom = top + hh;
    }
    w = Math.max(8, right - left);
    hh = Math.max(8, bottom - top);
    // move the centre by the local offset of the new box, rotated back to canvas space
    const ox = (left + right) / 2;
    const oy = (top + bottom) / 2;
    const cx = st.x + st.w / 2 + ox * cos - oy * sin;
    const cy = st.y + st.h / 2 + ox * sin + oy * cos;
    return { ...tr, w, h: hh, x: cx - w / 2, y: cy - hh / 2 };
  }

  // ── keyboard + context menu ──
  comp.addEventListener('keydown', (e) => {
    const l = sourceById(selection.get().instanceId);
    if (e.key === 'Escape') return selection.set({ instanceId: null, graphicId: null });
    if (!l || !e.key.startsWith('Arrow')) return;
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    const tr = tOf(l);
    if (e.key === 'ArrowLeft') tr.x -= step;
    if (e.key === 'ArrowRight') tr.x += step;
    if (e.key === 'ArrowUp') tr.y -= step;
    if (e.key === 'ArrowDown') tr.y += step;
    O.run('transform', { renderer: channel, graphicInstanceId: l.instanceId, key: l.key, layer: l.layer, transform: tr });
  });
  overlay.addEventListener('contextmenu', (e) => {
    const box = e.target.closest('.og-box');
    const l = box && sourceById(box.dataset.id);
    if (!l) return;
    e.preventDefault();
    selection.set({ instanceId: l.instanceId, graphicId: l.graphicId, renderer: channel });
    const tr = tOf(l);
    const set = (patch) => O.run('transform', { renderer: channel, graphicInstanceId: l.instanceId, key: l.key, layer: l.layer, transform: patch });
    const anchor = Object.assign(document.createElement('span'), { style: `position:fixed;left:${e.clientX}px;top:${e.clientY}px;width:1px;height:1px` });
    document.body.append(anchor);
    const slots = [...new Set(sourcesOf(state).map((x) => x.layer))].sort((a, b) => a - b);
    const above = slots.find((n) => n > l.layer);
    const below = [...slots].reverse().find((n) => n < l.layer);
    openMenu(anchor, [
      { icon: '⛶', label: t('compositor.fit'), onClick: () => set(null) },
      { icon: '✛', label: t('compositor.center'), onClick: () => set({ x: (W - tr.w) / 2, y: (H - tr.h) / 2 }) },
      { icon: '↔', label: t('compositor.centerH'), onClick: () => set({ x: (W - tr.w) / 2 }) },
      { icon: '↕', label: t('compositor.centerV'), onClick: () => set({ y: (H - tr.h) / 2 }) },
      { icon: '⟲', label: t('compositor.resetRotation'), disabled: !tr.rotation, onClick: () => set({ rotation: 0 }) },
      { icon: '✂', label: t('compositor.resetCrop'), disabled: !Object.values(tr.crop).some(Boolean), onClick: () => set({ crop: { l: 0, t: 0, r: 0, b: 0 }, w: tr.w * (W / Math.max(1, W - tr.crop.l - tr.crop.r)), h: tr.h * (H / Math.max(1, H - tr.crop.t - tr.crop.b)) }) },
      '-',
      // forward/backward exchange the whole slot with the nearest one above/below, or step one number when there is none
      { icon: '▲', label: t('compositor.forward'), disabled: l.layer >= 999, onClick: () => O.run('move', { renderer: channel, graphicInstanceId: l.instanceId, key: l.key, layer: l.layer, to: above ?? l.layer + 1, swap: true }) },
      { icon: '▼', label: t('compositor.backward'), disabled: l.layer === 0, onClick: () => O.run('move', { renderer: channel, graphicInstanceId: l.instanceId, key: l.key, layer: l.layer, to: below ?? l.layer - 1, swap: true }) },
    ]);
    setTimeout(() => anchor.remove(), 0);
  });

  van.add(el, div({ class: 'og-panel' }, comp));

  // ── header ──
  // Channel selector first: which renderer's composition is being edited. The channel is per panel (tab
  // state), so two Compositors can edit two channels; only the selected *source* is shared per page.
  let channel = ctx.state.get().renderer ?? selection.get().renderer ?? null;
  const setChannel = (id) => {
    if (!id || id === channel) return;
    channel = id;
    ctx.state.set({ renderer: id });
    watch(id);
    rsel.value = id;
  };
  const rsel = ctx.header.addSelect({ title: t('layers.renderer'), onChange: (id) => setChannel(id) });
  ctx.header.addToggle({
    icon: '⌖',
    label: t('compositor.snap'),
    title: t('compositor.snapTitle'),
    value: snap,
    onChange: (v) => {
      snap = v;
      ctx.state.set({ snap });
    },
  });
  ctx.header.addToggle({
    icon: '▭',
    label: t('compositor.safe'),
    title: t('compositor.safeTitle'),
    value: safe,
    onChange: (v) => {
      safe = v;
      ctx.state.set({ safe });
      renderSafe();
    },
  });
  ctx.header.addSpacer();
  ctx.header.addButton({ icon: '↻', title: t('compositor.reloadPreview'), onClick: () => frame.contentWindow?.location.reload() });
  ctx.header.addButton({ icon: '↗', title: t('layers.openOutput'), onClick: () => window.open(`${RENDERER_PAGE}?renderer=${encodeURIComponent(channel ?? '')}`, '_blank', 'noopener') });

  let offState = null;
  const watch = (rid) => {
    offState?.();
    setPreview(rid);
    offState = O.watchRenderer(rid, (st) => {
      state = st;
      if (st && (st.width !== W || st.height !== H)) {
        W = st.width;
        H = st.height;
        fit();
      }
      renderBoxes();
    });
  };
  watch(channel);
  const offSel = selection.on(() => renderBoxes());
  // Channel options (Program · 1920×1080, …) and follow selection changes made in the other OGraf panels.
  // Channels are live from KV config.ograf.renderers; a channel added in the Sources menu appears here too.
  const offRenderers = O.onRenderers((rs) => {
    if (!rs.some((r) => r.id === channel)) channel = rs.some((r) => r.id === selection.get().renderer) ? selection.get().renderer : rs[0]?.id ?? null;
    rsel.setOptions(rs.map((r) => ({ value: r.id, label: r.name })));
    rsel.value = channel ?? '';
    if (channel) watch(channel);
  });
  requestAnimationFrame(fit);
  return () => {
    ro.disconnect();
    offSel();
    offRenderers();
    offState?.();
  };
}
