/**
 * Pictures of cues on the stage: each cue by itself in the Stage panel's 3D view (viz/), drawn off screen. They are made
 * from the records and never saved, so a cue or a rig that changes gets a new picture.
 *
 * The camera is the Home that an operator saved in a Stage panel (savedHome), else one that fits the whole rig.
 *
 *   const pics = stagePictures(ctx, show, { onPicture, onError })
 *   pics.of(key, cue) → the picture's URL (the last one while a new one is drawn), or null until onPicture()
 *   pics.dispose()
 *
 * three.js and the view load with the first picture. One picture is drawn per animation frame, none while the panel is hidden.
 */
import { list } from './model.js';
import { posesOf } from './pose.js';
import { imageUrl } from './pictures.js';
import { WIRE_BG } from './render.js';
import { cueWire } from './thumbs.js';

const [WIDTH, HEIGHT] = [480, 300];
const CLOSER = 0.6;

const isPoint = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
const homeIn = (node) => {
  if (node?.type === 'split') return homeIn(node.a) ?? homeIn(node.b);
  const homes = (node?.tabs ?? []).filter((tab) => tab.panel === 'dmx/stage').map((tab) => tab.state?.home);
  return homes.find((home) => isPoint(home?.position) && isPoint(home?.target)) ?? null;
};

/**
 * The Home saved in a Stage panel (its state, in the layout record): of this layout, else of the first layout that has one,
 * so a layout without a Stage panel shows the same pictures. `layouts` is a Map id → record. { position, target } or null.
 */
export function savedHome(layouts, layoutId = null) {
  const rank = ([id, l]) => (id === layoutId ? -Infinity : (l.order ?? 99));
  const sorted = [...layouts].sort((a, b) => rank(a) - rank(b) || a[0].localeCompare(b[0]));
  for (const [, l] of sorted) {
    const home = homeIn(l.tree);
    if (home) return home;
  }
  return null;
}

export function stagePictures(ctx, show, { onPicture, onError }) {
  const { model } = show;
  const pictures = new Map(); // key → { url, values, rig, home }
  const queue = new Map(); // key → cue
  let viz = null;
  let patched = null; // the rig the view holds
  let placed = null; // the Home its camera is at
  let home = null; // the saved Home as JSON, or 'null'; null until the layouts are here
  let busy = false;
  let gone = false;

  const fresh = (key, cue) => {
    const p = pictures.get(key);
    return p?.values === cue.values && p.rig === show.index() && p.home === home;
  };

  const layouts = new Map();
  const unwatch = ctx.kv.watch('layout/*', (key, layout) => {
    if (layout) layouts.set(key.slice('layout/'.length), layout);
    else layouts.delete(key.slice('layout/'.length));
    if (home !== null) aim();
  });
  unwatch.ready.then(() => !gone && aim());
  function aim() {
    const now = JSON.stringify(savedHome(layouts, ctx.shell.layoutId?.()));
    if (now === home) return;
    home = now;
    onPicture();
    work();
  }

  async function open() {
    const { default: Visualizer } = await import('../viz/visualizer.js');
    if (gone) return null;
    const none = () => {};
    const view = new Visualizer(document.createElement('canvas'), { background: WIRE_BG, accent: 'white', onPick: none, onHover: none, onMove: none, onImage: again });
    view.suspend(true);
    view.resize(WIDTH, HEIGHT);
    return view;
  }
  /** A gobo has loaded: the pictures so far show a pattern in its place. */
  function again() {
    for (const p of pictures.values()) p.rig = null;
    if (!gone) onPicture();
  }
  function patch(rig) {
    if (rig === patched && home === placed) return;
    if (rig !== patched) {
      const fixtures = list(model, 'fixture');
      viz.setPatch({ fixtures, types: model.rec['fixture-type'], poses: posesOf(fixtures), nameOf: (id) => model.rec['channel-type'].get(id)?.name ?? '', imageUrl: (ref) => imageUrl(ctx, ref), retype: true });
    }
    [patched, placed] = [rig, home];
    const saved = JSON.parse(home);
    viz.setHome(saved);
    viz.home(0);
    if (saved) return;
    // The view of the whole rig, but closer: a small picture has no room around it to spare.
    const { position, target } = viz.viewpoint();
    viz.setHome({ target, position: position.map((v, k) => target[k] + (v - target[k]) * CLOSER) });
    viz.home(0);
  }
  async function work() {
    if (busy || home === null) return;
    busy = true;
    try {
      while (queue.size && !gone && !ctx.suspended) {
        viz ??= await open();
        if (!viz) return;
        const [key, cue] = queue.entries().next().value;
        queue.delete(key);
        const rig = show.index();
        if (fresh(key, cue)) continue;
        patch(rig);
        const from = home;
        viz.picture(cueWire(model, cue));
        const blob = await new Promise((done) => viz.canvas.toBlob(done, 'image/webp', 0.85));
        if (gone || !blob) return;
        const before = pictures.get(key)?.url;
        pictures.set(key, { url: URL.createObjectURL(blob), values: cue.values, rig, home: from });
        onPicture();
        if (before) URL.revokeObjectURL(before);
        await new Promise(requestAnimationFrame);
      }
    } catch (err) {
      queue.clear();
      if (!gone) onError(err);
    } finally {
      busy = false;
    }
  }
  ctx.onSuspend?.((on) => !on && !gone && work());

  return {
    of(key, cue) {
      if (!fresh(key, cue)) {
        queue.set(key, cue);
        work();
      }
      return pictures.get(key)?.url ?? null;
    },
    dispose() {
      gone = true;
      unwatch();
      queue.clear();
      viz?.dispose();
      viz = null;
      for (const p of pictures.values()) URL.revokeObjectURL(p.url);
    },
  };
}
