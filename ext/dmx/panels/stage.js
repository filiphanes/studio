/**
 * Stage: the rig in 3D, lit by what the local mirror sends to the wires (~30 Hz while visible): beams in haze, their
 * light on the floor, gobos, bodies that pan and tilt. Clicking selects a fixture (Shift/Ctrl/⌘ adds), the selection
 * is outlined. With Arrange on, dragging a fixture moves it, and its `position` is written on release; a fixture that
 * was never placed hangs on a grid (lib/pose.js). Rotation is edited in the Inspector.
 * Like DMX Output it needs no backend to preview; a banner says when the output is not running.
 *
 * The view itself is viz/, adapted from ASLS Studio and GPL-3.0 (ext/dmx/THIRD_PARTY.md), on three.js. Both load when
 * the first Stage panel mounts, so no other panel pays for them.
 */
export const icon = 'stage'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'monitor';
import { useShow } from '../lib/store.js';
import { get, list, nameOf } from '../lib/model.js';
import { posesOf } from '../lib/pose.js';
import { WIRE_BG } from '../lib/render.js';
import { imageUrl } from '../lib/pictures.js';
import { dmxSelection, injectStyles, patchRecord } from '../lib/ui.js';

const CSS = `
.dmx-stage { position:relative; flex:1; min-height:0; overflow:hidden; }
.dmx-stage canvas { position:absolute; inset:0; width:100%; height:100%; display:block; touch-action:none; cursor:grab; }
.dmx-stage canvas.hit { cursor:pointer; }
.dmx-stage.arrange canvas.hit { cursor:move; }
.dmx-stage canvas:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.dmx-stage-at { position:absolute; left:0; bottom:0; max-width:100%; box-sizing:border-box; padding:3px 6px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:11px/1.4 var(--mono); color:var(--text); background:var(--panel); pointer-events:none; }
.dmx-stage .sc-empty { position:absolute; inset:0; }
.dmx-stage [hidden] { display:none; }
`;

const QUALITY = ['auto', 'guides', 'low', 'medium', 'high'];
const HAZE = [0, 25, 50, 100];
const EXPOSURE = [50, 100, 200];
/** The records that change what hangs on the stage. */
const RIG = ['fixture', 'fixture-type', 'channel-type'];

export function mount(el, ctx) {
  const { h, Empty, Banner } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx, { frames: true });
  const model = show.model;
  const sel = dmxSelection(ctx, show);
  let viz = null;
  let gone = false;
  let opened = false; // the camera has been sent Home over a rig

  const options = () => {
    const { quality = 'auto', haze = 50, exposure = 100 } = ctx.state.get();
    return { quality: QUALITY.includes(quality) ? quality : 'auto', haze: HAZE.includes(haze) ? haze : 50, exposure: EXPOSURE.includes(exposure) ? exposure : 100 };
  };
  const setOption = (patch) => {
    ctx.state.set(patch);
    viz?.setOptions(options());
  };

  // ── header: camera · quality · haze · exposure · spacer · arrange ──
  ctx.header.addMenu({
    icon: 'camera',
    label: t('stage.camera'),
    items: () => [
      { label: t('stage.home'), onClick: () => viz?.home() },
      { label: t('stage.frame'), onClick: () => viz?.frame(sel.fixtures()) },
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
  /** One choice of the picture: a button that says what is chosen (its tooltip too, when the header has room only for icons). */
  const choice = (key, icon, values, nameOf) => {
    const text = () => `${t(`stage.${key}`)}: ${nameOf(options()[key])}`;
    const pick = (v) => {
      setOption({ [key]: v });
      menu.setLabel(text());
      menu.setTitle(text());
    };
    const menu = ctx.header.addMenu({ icon, label: text(), items: () => values.map((v) => ({ label: nameOf(v), active: options()[key] === v, onClick: () => pick(v) })) });
  };
  choice('quality', 'image', QUALITY, (v) => t(`stage.quality.${v}`));
  choice('haze', 'haze', HAZE, (v) => t(`stage.haze.${v}`));
  choice('exposure', 'exposure', EXPOSURE, (v) => `${v} %`);
  ctx.header.addSpacer();
  ctx.header.addToggle({
    icon: 'edit',
    title: t('stage.arrange'),
    value: false, // never remembered: a drag that moves the rig is asked for each time
    onChange: (on) => {
      wrap.classList.toggle('arrange', on);
      if (viz) viz.arrange = on;
    },
  });
  function setHome(home) {
    ctx.state.set({ home });
    viz?.setHome(home);
  }

  const banner = Banner({ level: 'warn', hidden: true }, t('common.outputDown'));
  const errText = h('span');
  const errBanner = Banner({ level: 'err', hidden: true }, errText);
  const canvas = h('canvas', { tabindex: '0', role: 'img', 'aria-label': t('stage.canvas') });
  const none = Empty(t('fixtures.empty'), t('output.noneHint'));
  const readout = h('div', { class: 'dmx-stage-at', hidden: true }); // the fixture under the pointer
  const wrap = h('div', { class: 'dmx-stage' }, canvas, none, readout);
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), banner, errBanner, wrap));

  const describe = (id) => {
    const f = id == null ? null : get(model, 'fixture', id);
    readout.hidden = !f;
    if (f) readout.textContent = `${id} ${nameOf(model, 'fixture', id)} · ${f.universe}.${f.address}`;
    canvas.classList.toggle('hit', !!f);
  };

  // ── the rig ──
  function patch(retype = false) {
    const fixtures = list(model, 'fixture');
    none.hidden = fixtures.length > 0;
    if (!viz) return;
    viz.setPatch({
      fixtures,
      types: model.rec['fixture-type'],
      poses: posesOf(fixtures),
      nameOf: (id) => model.rec['channel-type'].get(id)?.name ?? '',
      imageUrl: (ref) => imageUrl(ctx, ref),
      retype,
    });
    viz.readFrames(show.wire);
    if (!opened && fixtures.length) {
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

  async function move(positions) {
    const done = await Promise.all([...positions].map(([id, position]) => patchRecord(ctx, `dmx/fixture/${id}`, { position })));
    if (!gone && done.some((r) => !r)) patch(); // refused (already toasted): back to where the record says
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
        onPick: (id, e) => {
          const add = e.shiftKey || e.metaKey || e.ctrlKey;
          if (id != null) sel.toggleFixture(id, { add });
          else if (!add) sel.selectFixtures([]);
        },
        onHover: describe,
        onMove: move,
      });
      viz.arrange = wrap.classList.contains('arrange');
      viz.setOptions(options());
      viz.setSelection(sel.fixtures());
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
    const act = { Home: () => viz.home(), f: () => viz.frame(sel.fixtures()) }[e.key];
    if (!act) return;
    e.preventDefault();
    e.stopPropagation();
    act();
  });

  show.onFrame(() => viz?.readFrames(show.wire));
  show.on(render);
  sel.on(() => viz?.setSelection(sel.fixtures()));
  ctx.onSuspend?.((on) => viz?.suspend(on));
  ctx.backend.onChange(() => (banner.hidden = ctx.backend.online));
  render();
}
