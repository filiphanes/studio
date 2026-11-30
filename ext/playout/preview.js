/**
 * One WHEP preview surface, shared by the playout panels (GSTREAMER.md §2.5, T31).
 *
 * A panel mounts it once and points it at a WHEP target (`<c>`, `<c>/<n>`, `<c>/<n>/next`, `input/<i>`); the
 * helper owns the `<video>`, the `WhepClient` and the session's life cycle, so the panels never duplicate the
 * WHEP code. A session is released whenever the preview is not wanted:
 *
 * - the panel is unmounted (`ctx.addDisposer`);
 * - the tab is hidden (`ctx.onSuspend`; the session starts again on resume);
 * - the playout backend is offline (`ctx.backend.onChange`);
 * - the stage has no size (a hidden panel or a pane too small to show a preview — `ResizeObserver`);
 * - the panel turns the preview off or the target becomes null.
 *
 * The engine may be offline: the video then stays black, the client retries with its own backoff and the
 * panel's overlay keeps working. Nothing here draws a status; `stage.dataset.previewState` carries the
 * client's `WhepClient` state (`connecting`, `live`, `waiting`, `failed`, `stopped`) for a panel that wants it.
 *
 * `overlay` is an empty, absolutely positioned, pointer-transparent layer above the video; the Multiview
 * draws its cell names into it. `frameRect(stage, aspect)` is the letterboxed picture area of an
 * `object-fit: contain` video, in CSS pixels, for an overlay that must follow the picture.
 */
import { WhepClient } from './whep-client.js';

const CSS = `
.plv { position:relative; min-width:0; min-height:0; overflow:hidden; background:#000; outline:none; }
.plv:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.plv-video { position:absolute; inset:0; width:100%; height:100%; object-fit:contain; background:#000; display:block; }
.plv-overlay { position:absolute; inset:0; pointer-events:none; }
`;

/**
 * The picture area of an `object-fit: contain` video in a box of `el`'s size, in CSS pixels relative to the
 * box. `aspect` is the channel's width / height; a missing or invalid one is 16:9.
 */
export function frameRect(el, aspect) {
  const w = el.clientWidth;
  const h = el.clientHeight;
  const a = Number(aspect) > 0 ? Number(aspect) : 16 / 9;
  let fw = w;
  let fh = w / a;
  if (fh > h) {
    fh = h;
    fw = h * a;
  }
  return { x: (w - fw) / 2, y: (h - fh) / 2, w: fw, h: fh };
}

/**
 * @param {object} ctx the panel context
 * @param {{ target?: string|null, label?: string, className?: string }} [options]
 * @returns {{
 *   stage: HTMLDivElement, video: HTMLVideoElement, overlay: HTMLDivElement,
 *   setTarget: (target: string|null) => void, setEnabled: (on: boolean) => void,
 *   retry: () => void, dispose: () => void, state: () => string, target: () => string|null
 * }}
 */
export function createPreview(ctx, { target = null, label = '', className = '' } = {}) {
  const { h, injectCss } = ctx.ui;
  injectCss('playout-preview', CSS);

  const video = h('video', { class: 'plv-video', autoplay: '', playsinline: '', muted: '', 'aria-hidden': 'true' });
  video.muted = true;
  video.playsInline = true;
  const overlay = h('div', { class: 'plv-overlay' });
  const stage = h('div', { class: ['plv', className].filter(Boolean).join(' '), role: 'group', tabindex: '0' }, video, overlay);
  if (label) stage.setAttribute('aria-label', label);

  let current = target == null || target === '' ? null : String(target);
  let enabled = true;
  let suspended = !!ctx.suspended;
  let online = ctx.backend ? ctx.backend.online !== false : true;
  let sized = true;
  let disposed = false;
  let client = null;
  let chain = Promise.resolve(); // one start/stop at a time; a newer sync supersedes an older one

  if (current) stage.dataset.target = current;
  stage.dataset.previewState = 'stopped';

  const setState = (state, detail = undefined) => {
    stage.dataset.previewState = state;
    if (state === 'failed' && detail?.message) stage.dataset.previewError = String(detail.message);
    else delete stage.dataset.previewError;
  };

  const shouldRun = () => !disposed && enabled && !suspended && online && sized && !!current;

  async function apply() {
    const old = client;
    client = null;
    if (old) {
      try {
        await old.stop();
      } catch {
        /* the hub or the backend may be gone; the WHEP graph has its own grace period */
      }
      setState('stopped');
    }
    if (!shouldRun()) {
      if (video.srcObject) video.srcObject = null;
      return;
    }
    const next = new WhepClient({
      target: current,
      video,
      onState: (state, detail) => {
        if (client === next) setState(state, detail);
      },
    });
    client = next;
    // The first offer may wait on the backend (the `wr` graph, the engine); the sync chain must not.
    void next.start().catch((err) => {
      if (client === next) setState('failed', { message: err?.message ?? String(err) });
    });
  }

  /** Queue one apply; every call ends in the state the variables say, so a burst of changes settles on the last. */
  const sync = () => {
    if (disposed) return chain;
    chain = chain.then(apply, apply);
    return chain;
  };

  const setTarget = (nextTarget) => {
    const value = nextTarget == null || nextTarget === '' ? null : String(nextTarget);
    if (value === current) return;
    current = value;
    if (value) stage.dataset.target = value;
    else delete stage.dataset.target;
    void sync();
  };

  const setEnabled = (on) => {
    const value = !!on;
    if (value === enabled) return;
    enabled = value;
    void sync();
  };

  /** Retry a session that gave up (the target was not running yet, or the backend had just started). */
  const retry = () => {
    const state = stage.dataset.previewState;
    if (state === 'failed' || state === 'stopped') void sync();
  };

  ctx.onSuspend((on) => {
    suspended = on;
    void sync();
  });
  ctx.backend?.onChange((up) => {
    online = up;
    void sync();
  });

  // A visible stage is a stage with a picture area; a hidden pane, a display:none stage or a pane too small
  // for CSS to show it must not keep a WHEP session. The observer also starts the first session after layout.
  const ro = new ResizeObserver((entries) => {
    const rect = entries[0]?.contentRect;
    const next = !!rect && rect.width > 0 && rect.height > 0;
    if (next === sized) return;
    sized = next;
    void sync();
  });
  ro.observe(stage);

  /** Release this preview now (a panel that removes its surface before unmount); idempotent. */
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    ro.disconnect();
    const old = client;
    client = null;
    if (old) void old.stop().catch(() => {});
    if (video.srcObject) video.srcObject = null;
  };
  ctx.addDisposer(dispose);

  void sync();
  return {
    stage,
    video,
    overlay,
    setTarget,
    setEnabled,
    retry,
    dispose,
    state: () => stage.dataset.previewState ?? 'stopped',
    target: () => current,
  };
}

export default createPreview;
