/**
 * Stage: the rig in 3D, lit by what the local mirror sends to the wires (~30 Hz while visible): beams in haze, their
 * light on the floor and the scenery, gobos, bodies that pan and tilt. Clicking selects a fixture (Shift/Ctrl/⌘ adds),
 * a Ctrl or ⌘ drag all in a rectangle; the selection is outlined.
 *
 *  - Aim: a click or a drag on the stage points the selected moving heads there, through the programmer.
 *  - Arrange: dragging moves a fixture or a piece of scenery, the ring turns what is selected, and the record is written on
 *    release. The header then also adds scenery (`dmx/scenery/<id>`, lib/scenery.js) and lines fixtures up (lib/pose.js).
 *    A fixture that was never placed hangs on a grid.
 *
 * Like DMX Output it needs no backend to preview; a banner says when the output is not running.
 *
 * The view itself is viz/, adapted from ASLS Studio and GPL-3.0 (ext/dmx/THIRD_PARTY.md), on three.js. Both load when
 * the first Stage panel mounts, so no other panel pays for them.
 */
export const icon = 'stage'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'monitor';
import { markPickerDismissed, pickerDismissed, placePicker } from '@studio/ui-kit';
import { useShow } from '../lib/store.js';
import { get, list, nameOf, nextId, progKey, recordKey } from '../lib/model.js';
import { ALIGNMENTS, aligned, posesOf, snap } from '../lib/pose.js';
import { WIRE_BG } from '../lib/render.js';
import { imageUrl } from '../lib/pictures.js';
import { PIECES, newPiece, pieceBeside } from '../lib/scenery.js';
import { dmxSelection, injectStyles, patchRecord, programmerWriter, putRecord, removeRecord } from '../lib/ui.js';
import { jobOf } from '../viz/decode.js';

const CSS = `
.dmx-stage { position:relative; flex:1; min-height:0; overflow:hidden; }
.dmx-stage canvas { position:absolute; inset:0; width:100%; height:100%; display:block; touch-action:none; cursor:grab; }
.dmx-stage canvas.hit { cursor:pointer; }
.dmx-stage.arrange canvas.hit { cursor:move; }
.dmx-stage.aim canvas { cursor:crosshair; }
.dmx-stage canvas.turn { cursor:ew-resize; }
.dmx-stage-box { position:absolute; box-sizing:border-box; border:1px solid var(--accent); background:color-mix(in srgb, var(--accent) 15%, transparent); pointer-events:none; }
.dmx-stage canvas:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.dmx-stage-pop { min-width:0; padding:8px 4px; overflow:hidden; }
.dmx-stage-pop:popover-open { display:flex; flex-direction:column; align-items:center; }
.dmx-stage-pop output { min-width:5ch; text-align:center; font:600 11px/1 var(--mono); }
.dmx-stage-pop sc-fader { height:180px; }
.dmx-stage-pop sc-fader::part(readout) { display:none; }
.dmx-stage-at { position:absolute; left:0; bottom:0; max-width:100%; box-sizing:border-box; padding:3px 6px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:11px/1.4 var(--mono); color:var(--text); background:var(--panel); pointer-events:none; }
.dmx-stage .sc-empty { position:absolute; inset:0; }
.dmx-stage [hidden] { display:none; }
`;

const QUALITY = ['auto', 'guides', 'low', 'medium', 'high'];
/** What the header has a fader for, in %; `at` and `from`: a value's place on it, 0 to 1, and back. Exposure goes by ratio: twice as bright is as far from 100 as half. */
const FADERS = {
  haze: { min: 0, max: 100, normal: 50, at: (v) => v / 100, from: (p) => Math.round(p * 100) },
  exposure: { min: 25, max: 400, normal: 100, at: (v) => Math.log(v / 25) / Math.log(16), from: (p) => Math.round(25 * 16 ** p) },
};
/** The records that change what hangs on the stage. */
const RIG = ['fixture', 'fixture-type', 'channel-type', 'scenery'];

export function mount(el, ctx) {
  const { h, Empty, Banner } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx, { frames: true });
  const model = show.model;
  const sel = dmxSelection(ctx, show);
  const program = programmerWriter(ctx);
  let viz = null;
  let gone = false;
  let release = null; // Esc is ours while a drag runs
  let opened = false; // the camera has been sent Home over a rig

  const options = () => {
    const saved = ctx.state.get();
    const of = (key, { min, max, normal }) => (Number.isFinite(saved[key]) ? Math.min(max, Math.max(min, saved[key])) : normal);
    return { quality: QUALITY.includes(saved.quality) ? saved.quality : 'auto', haze: of('haze', FADERS.haze), exposure: of('exposure', FADERS.exposure) };
  };
  const setOption = (patch) => {
    ctx.state.set(patch);
    viz?.setOptions(options());
  };

  // ── header: camera · quality · haze · exposure · spacer · (scenery · align) · aim · arrange ──
  ctx.header.addMenu({
    icon: 'camera',
    label: t('stage.camera'),
    items: () => [
      { label: t('stage.home'), onClick: () => viz?.home() },
      { label: t('stage.frame'), onClick: () => viz?.frame() },
      '-',
      { label: t('stage.front'), onClick: () => viz?.view('negY') },
      { label: t('stage.left'), onClick: () => viz?.view('negX') },
      { label: t('stage.right'), onClick: () => viz?.view('posX') },
      { label: t('stage.top'), onClick: () => viz?.view('posZ') },
      '-',
      { label: t('stage.setHome'), onClick: () => setHome(viz?.viewpoint() ?? null) },
      ...(ctx.state.get().home ? [{ label: t('stage.clearHome'), onClick: () => setHome(null) }] : []),
    ],
  });
  /** A button that says what is chosen (its tooltip too, when the header has room only for icons); returns what refreshes it. */
  const says = (add, key, nameOf, o) => {
    const text = () => `${t(`stage.${key}`)}: ${nameOf(options()[key])}`;
    const button = add({ ...o, label: text() });
    return () => (button.setLabel(text()), button.setTitle(text()));
  };
  const qualityName = (v) => t(`stage.quality.${v}`);
  const qualityChanged = says(ctx.header.addMenu, 'quality', qualityName, {
    icon: 'image',
    items: () => QUALITY.map((v) => ({ label: qualityName(v), active: options().quality === v, onClick: () => (setOption({ quality: v }), qualityChanged()) })),
  });
  const percent = (v) => `${v} %`;
  for (const key of Object.keys(FADERS)) {
    const changed = says(ctx.header.addButton, key, percent, { icon: key, onClick: (_e, { el: button }) => pickerDismissed(button) || openFader(key, button, changed) });
  }
  ctx.header.addSpacer();
  const tools = [
    ctx.header.addMenu({ icon: 'plus', label: t('stage.add'), items: sceneryItems }),
    ctx.header.addMenu({ icon: 'layout', label: t('stage.align'), items: () => ALIGNMENTS.map((how) => ({ label: t(`stage.align.${how}`), onClick: () => align(how) })) }),
  ];
  for (const { el: b } of tools) b.hidden = true;
  // Never remembered: a click that moves lights or the rig is asked for each time.
  const mode = (icon, name, set) =>
    ctx.header.addToggle({
      icon,
      title: t(`stage.${name}`),
      onChange: (on) => {
        wrap.classList.toggle(name, on);
        set(on);
      },
    });
  const aim = mode('crosshair', 'aim', (on) => viz?.setAiming(on));
  const arrange = mode('edit', 'arrange', (on) => {
    for (const { el: b } of tools) b.hidden = !on;
    viz?.setArrange(on);
  });
  function setHome(home) {
    ctx.state.set({ home });
    viz?.setHome(home);
  }

  /** The fader of haze or exposure under its button: the picture follows it. */
  let open = null; // { key, pop }
  ctx.addDisposer(() => open?.pop.remove());
  function openFader(key, button, changed) {
    if (open?.key === key) return open.pop.hidePopover(); // a second click on its button
    const { normal, at, from } = FADERS[key];
    const readout = h('output', {});
    const fader = h('sc-fader', { wheel: '', 'aria-label': t(`stage.${key}`), default: String(at(normal)), value: String(at(options()[key])) });
    const pop = h('div', { class: 'picker dmx-stage-pop', popover: 'auto', role: 'dialog', 'aria-label': t(`stage.${key}`) }, readout, fader);
    const read = () => {
      readout.textContent = percent(options()[key]);
      fader.setAttribute('aria-valuetext', readout.textContent);
    };
    fader.addEventListener('input', (e) => {
      setOption({ [key]: from(e.detail.value) });
      changed();
      read();
    });
    pop.addEventListener('toggle', (e) => {
      if (e.newState !== 'closed') return;
      markPickerDismissed(button);
      pop.remove();
      if (open?.pop === pop) open = null;
    });
    open = { key, pop };
    document.body.append(pop);
    read();
    pop.showPopover({ source: button });
    placePicker(button, pop);
    fader.focus();
  }

  // ── scenery ──
  /** The piece that is selected, or null. */
  const piece = () => {
    const s = sel.current();
    return s?.kind === 'dmx.scenery' ? get(model, 'scenery', s.id) : null;
  };
  function putPiece(record) {
    const id = nextId(model, 'scenery');
    putRecord(ctx, recordKey('scenery', id), record);
    sel.pick('scenery', id);
  }
  function sceneryItems() {
    const pieces = list(model, 'scenery');
    const own = piece();
    const add = (name) => {
      const [x, y] = (viz?.viewpoint().target ?? [0, 0]).map((v) => snap(v));
      putPiece(newPiece(name, t(`stage.add.${name}`), { x, y }, pieces));
    };
    const { id, ...record } = own ?? {};
    return [
      ...Object.keys(PIECES).map((name) => ({ label: t(`stage.add.${name}`), onClick: () => add(name) })),
      ...(own ? ['-', { icon: 'copy', label: t('objects.duplicate'), onClick: () => putPiece(pieceBeside(record, pieces)) }, { icon: 'trash', label: t('objects.delete'), confirm: true, onClick: () => removeRecord(ctx, recordKey('scenery', id)) }] : []),
    ];
  }

  // ── arrange and aim ──
  /** Write what changed of fixtures or scenery: Map(id → { position?, rotation? }). */
  async function write(kind, patches) {
    const done = await Promise.all([...patches].map(([id, fields]) => patchRecord(ctx, recordKey(kind, id), fields)));
    if (!gone && done.some((r) => !r)) patch(); // refused (already toasted): back to where the record says
  }
  function align(how) {
    if (piece()) return; // the fixtures selected before it are not outlined
    const poses = posesOf(list(model, 'fixture'));
    write('fixture', aligned(new Map(sel.fixtures().filter((id) => poses.has(id)).map((id) => [id, poses.get(id)])), how));
  }
  /** Pan and tilt, 0 to 1, into the programmer: Map(id → { pan, tilt }). */
  function aimAt(values) {
    if (!ctx.backend.online) return; // the banner says so
    const out = [];
    for (const [id, to] of values) {
      for (const ch of sel.channels(id)) {
        const v = to[jobOf(model.rec['channel-type'].get(ch.channelType)?.name)?.role];
        if (v !== undefined) out.push([progKey(id, ch.subId ?? 0, ch.channelType), v]);
      }
    }
    if (out.length) program(out);
  }

  const banner = Banner({ level: 'warn', hidden: true }, t('common.outputDown'));
  const errText = h('span');
  const errBanner = Banner({ level: 'err', hidden: true }, errText);
  const canvas = h('canvas', { tabindex: '0', role: 'img', 'aria-label': t('stage.canvas') });
  const none = Empty(t('fixtures.empty'), t('output.noneHint'));
  const readout = h('div', { class: 'dmx-stage-at', hidden: true }); // the fixture under the pointer
  const box = h('div', { class: 'dmx-stage-box', hidden: true });
  const wrap = h('div', { class: 'dmx-stage' }, canvas, none, readout, box);
  ctx.container.dataset.arrows = ''; // they turn the camera: ← is not BACK here
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), banner, errBanner, wrap));

  const describe = (hit) => {
    const r = hit && get(model, hit.kind, hit.id);
    readout.hidden = !r;
    if (r) readout.textContent = hit.kind === 'fixture' ? `${r.id} ${nameOf(model, 'fixture', r.id)} · ${r.universe}.${r.address}` : nameOf(model, 'scenery', r.id);
    canvas.classList.toggle('hit', !!r);
  };
  const outline = () => {
    const own = piece();
    viz?.setSelection(own ? [own.id] : sel.fixtures(), own ? 'scenery' : 'fixture');
  };

  // ── the rig ──
  function patch(retype = false) {
    const fixtures = list(model, 'fixture');
    const { scenery } = model.rec;
    const something = fixtures.length > 0 || scenery.size > 0;
    none.hidden = something;
    if (!viz) return;
    viz.setPatch({
      fixtures,
      scenery,
      types: model.rec['fixture-type'],
      poses: posesOf(fixtures),
      nameOf: (id) => model.rec['channel-type'].get(id)?.name ?? '',
      imageUrl: (ref) => imageUrl(ctx, ref),
      retype,
    });
    viz.readFrames(show.wire);
    outline(); // a new piece is selected before its record is here
    if (!opened && something) {
      opened = true;
      viz.home(0);
    }
  }

  function render(change) {
    banner.hidden = ctx.backend.online;
    const ms = show.mirrorState;
    errBanner.hidden = !ms.error;
    errText.textContent = ms.error ? t('common.mirrorError', { error: ms.error }) : '';
    if (!change || change.all || RIG.some((k) => change.kinds.has(k))) patch(!change || change.all || change.kinds.has('channel-type'));
  }

  const size = () => viz?.resize(wrap.clientWidth, wrap.clientHeight);
  const ro = new ResizeObserver(size);
  ro.observe(wrap);
  ctx.addDisposer(() => {
    gone = true;
    ro.disconnect();
    viz?.dispose();
    viz = null;
  });

  import('../viz/visualizer.js')
    .then(({ default: Visualizer }) => {
      if (gone) return;
      viz = new Visualizer(canvas, {
        background: WIRE_BG,
        accent: getComputedStyle(el).getPropertyValue('--accent').trim() || 'white',
        home: ctx.state.get().home ?? null,
        onPick: (hit, e) => {
          const add = e.shiftKey || e.metaKey || e.ctrlKey;
          if (hit?.kind === 'scenery') sel.pick('scenery', hit.id);
          else if (hit) sel.toggleFixture(hit.id, { add });
          else if (!add) {
            ctx.selection.clear('dmx.scenery');
            sel.selectFixtures([]);
          }
        },
        onHover: describe,
        onArrange: write,
        onAim: aimAt,
        // Esc clears the programmer (`dmx.release`) in every panel of the lights: here it takes a drag back while there is one.
        onDragging: (cancel) => {
          release?.();
          release = cancel && ctx.commands.handle('dmx.release', cancel);
        },
        onBox: (r) => {
          box.hidden = !r;
          if (r) Object.assign(box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.right - r.left}px`, height: `${r.bottom - r.top}px` });
        },
        onBoxed: (ids) => sel.selectFixtures([...sel.fixtures(), ...ids], { parts: sel.parts() }),
      });
      viz.setArrange(arrange.value);
      viz.setAiming(aim.value);
      viz.setOptions(options());
      viz.suspend(!!ctx.suspended);
      size();
      patch(true);
    })
    .catch((err) => {
      if (gone) return;
      canvas.hidden = true;
      none.replaceWith(Empty(t('stage.noWebgl'), t('stage.noWebglHint')));
      console.warn('dmx stage:', err);
    });

  canvas.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || !viz) return;
    const act = { Home: () => viz.home(), f: () => viz.frame() }[e.key];
    if (!act) return;
    e.preventDefault();
    e.stopPropagation();
    act();
  });

  show.onFrame(() => viz?.readFrames(show.wire));
  show.on(render);
  sel.on(outline);
  ctx.onSuspend?.((on) => viz?.suspend(on));
  ctx.backend.onChange(() => (banner.hidden = ctx.backend.online));
  render();
}
