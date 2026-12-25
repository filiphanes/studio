/**
 * The base of Studio's graphics: an OGraf Web Component with one stage over the whole frame. A graphic puts its markup
 * into `this.stage`, paints its fields in `render(data)`, and gets from here:
 *
 *   the OGraf actions   load, updateAction, playAction, stopAction, dispose
 *   the fields          `get(key, fallback)`; an update carries only what changed
 *   the way in and out  a one second fade, placed on the moment the command names (`v_timing`)
 *   the look            the `.ograf-*` classes and `--ograf-*` properties of LOOK
 *   what it must undo   `every`, `on` and `makeMedia` are cleared by dispose
 *
 * _broadcast.mjs, _media.mjs, _surface.mjs and ../paper-shaders/_paper.mjs extend it for their families.
 */

const FADE_MS = 1000;
/** An update waits for its moment, but no longer than this (ms): a wrong clock must not freeze the graphic. */
const LONGEST_WAIT = 5000;

const FRAME = `
  :host { display: block; width: 100%; height: 100%; box-sizing: border-box; overflow: hidden; }
  .ograf-stage {
    position: absolute; inset: 0; box-sizing: border-box;
    display: flex; align-items: center; justify-content: center;
    will-change: transform, opacity;
  }
  /* Loaded, but not on air yet. */
  .ograf-out { opacity: 0; }
`;

/** Sizes are in vw: a graphic scales with the frame. */
const LOOK = `
  :host {
    --ograf-font-family: Arial;
    --ograf-h1-color: #f5f5f5;
    --ograf-h2-color: #ccc;
    --ograf-bg-color: #111;
    --ograf-rounding: .5vw;
  }
  .ograf-card {
    box-sizing: border-box; max-width: 100%; padding: .5vw 1vw;
    background: var(--ograf-bg-color); border-radius: var(--ograf-rounding);
  }
  .ograf-h1, .ograf-h2 { margin: 0; font-family: var(--ograf-font-family); font-weight: bold; }
  .ograf-h1 { font-size: 3vw; line-height: 1.1; color: var(--ograf-h1-color); }
  .ograf-h2 { font-size: 1.5vw; line-height: 1.2; color: var(--ograf-h2-color); }
`;

/** The nine places of the `position` field: a row (t, m, b) and a column (l, c, r). `full` fills the frame. */
const ROW = { t: 'flex-start', m: 'center', b: 'flex-end' };
const COLUMN = { l: 'flex-start', c: 'center', r: 'flex-end' };

export const truthy = (v) => v === true || /^(1|true)$/i.test(String(v));

export function toNum(v, fallback, min = -Infinity) {
  const n = parseFloat(v);
  return Number.isNaN(n) ? fallback : Math.max(min, n);
}

const styleOf = (css) => Object.assign(document.createElement('style'), { textContent: css });

export default class BaseGraphic extends HTMLElement {
  constructor() {
    super();
    this.__data = {};
    this.__playing = false;
    this.__startAt = undefined; // when it went on air (epoch ms)
    this.__delay = 0; // ms from now to the moment of the running action, negative when it is late
    this.__timers = [];
    this.__listeners = [];
    this.__mediaEl = null;
    this.stage = Object.assign(document.createElement('div'), { className: 'ograf-stage ograf-out' });
    // LOOK comes last: it wins over a rule of the same weight in the graphic's own <style>, which is in the stage.
    this.attachShadow({ mode: 'open' }).append(styleOf(FRAME), this.stage, styleOf(LOOK));
  }

  q(selector) {
    return this.shadowRoot.querySelector(selector);
  }

  // ── fields ──

  get(key, fallback) {
    return this.__data[key] ?? fallback;
  }

  /** The address of a file field: a full address or one from the root stays, a bare path is taken from the root. */
  url(value) {
    const address = String(value ?? '').trim();
    return !address || /^(https?:)?\/\/|^\//.test(address) ? address : `/${address}`;
  }

  setData(changed) {
    Object.assign(this.__data, changed);
    this.applyPosition();
    this.render(changed);
  }

  /** The graphic's own: paints `changed`, the fields of this update; `get` has all of them. */
  render() {}

  applyPosition() {
    const at = String(this.get('position', 'mc'));
    const full = at === 'full';
    const [row, column] = /^[tmb][lcr]$/.test(at) ? at : 'mc';
    Object.assign(this.stage.style, {
      alignItems: full ? 'stretch' : ROW[row],
      justifyContent: full ? 'stretch' : COLUMN[column],
      width: full ? '100%' : '',
      height: full ? '100%' : '',
      margin: '1vw',
      textAlign: 'left',
    });
  }

  // ── the moment of an action ──
  // A command may name the moment it takes effect in `v_timing`: `at` on the performance.now() clock, `atEpoch` on the
  // Date.now() one. Early, the action waits for it; late, it starts part way through, so renderers that got the
  // command at different times show the same frame. `timingPolicy = 'ignore'` acts on arrival.

  clock() {
    return Date.now();
  }

  delayOf(params) {
    const at = params?.v_timing?.at;
    if (this.timingPolicy === 'ignore' || !Number.isFinite(at)) return 0;
    return Math.max(-60_000, Math.min(60_000, at - performance.now()));
  }

  momentOf(params) {
    const at = params?.v_timing?.atEpoch;
    return this.timingPolicy !== 'ignore' && Number.isFinite(at) ? at : this.clock();
  }

  // ── OGraf ──

  async load(params) {
    if (params?.renderType !== 'realtime') throw new Error('Only realtime rendering is supported by this graphic');
    this.setData(params.data ?? {});
    return { statusCode: 200 };
  }

  async updateAction(params) {
    const ahead = this.delayOf(params);
    if (ahead > 0 && ahead <= LONGEST_WAIT) await new Promise((resolve) => setTimeout(resolve, ahead));
    this.setData(params?.data ?? {});
    return { statusCode: 200 };
  }

  async playAction(params) {
    const skip = !!params?.skipAnimation;
    if (!this.__playing) this.__startAt = this.momentOf(params);
    this.__playing = true;
    this.__delay = skip ? 0 : this.delayOf(params);
    this.playIn(skip);
    return { statusCode: 200 };
  }

  async stopAction(params) {
    this.__playing = false;
    this.__delay = params?.skipAnimation ? 0 : this.delayOf(params);
    this.playOut();
    return { statusCode: 200 };
  }

  async dispose() {
    this.__playing = false;
    this.clearTicks();
    this.clearMedia();
    for (const { target, type, fn, opts } of this.__listeners) target.removeEventListener(type, fn, opts);
    this.__listeners = [];
    this.__data = {};
    this.shadowRoot.replaceChildren();
    return { statusCode: 200 };
  }

  // ── in and out ──

  playIn(skip = false) {
    this.stage.classList.remove('ograf-out');
    this.__fade(1, skip);
  }

  playOut() {
    this.stage.classList.add('ograf-out');
    this.__fade(0);
  }

  __fade(opacity, skip = false) {
    const delay = Math.round(Math.max(-FADE_MS, this.__delay));
    this.stage.style.transition = skip ? 'none' : `opacity ${FADE_MS}ms ease-in-out ${delay}ms`;
    this.stage.style.opacity = String(opacity);
  }

  // ── timers, listeners and the media element ──

  every(ms, fn) {
    const id = setInterval(fn, ms);
    this.__timers.push(id);
    return id;
  }

  clearTicks() {
    this.__timers.forEach(clearInterval);
    this.__timers = [];
  }

  on(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    this.__listeners.push({ target, type, fn, opts });
  }

  /**
   * The graphic's one media element. Sound plays in a hidden <video> too: nobody clicks in a renderer page, and there
   * Chrome lets a muted <video> start and be unmuted, but refuses an <audio>.
   */
  makeMedia(kind, src, autoplay) {
    this.clearMedia();
    const audio = kind === 'audio';
    const el = document.createElement('video');
    el.dataset.kind = audio ? 'audio' : 'video';
    if (audio) el.style.display = 'none';
    el.src = this.url(src);
    if (autoplay) Object.assign(el, { autoplay: true, muted: !audio, playsInline: true });
    this.__mediaEl = el;
    return el;
  }

  /** 0 to 100. */
  setMediaVolume(volume) {
    if (this.__mediaEl) this.__mediaEl.volume = Math.min(100, toNum(volume, 100, 0)) / 100;
  }

  clearMedia() {
    const el = this.__mediaEl;
    this.__mediaEl = null;
    if (!el) return;
    el.pause();
    el.removeAttribute('src');
    el.load(); // lets go of the file
    el.remove();
  }
}
