// ===============================================================
// _broadcast.mjs — the shared base of the broadcast graphics pack
//
// logo_bug, breaking_news, name_super_dual, locator, title_card,
// bullet_list, results_bars, safe_area and quote_card extend this class
// (itself a BaseGraphic). The graphics own their motion: the theme's
// stage transition is replaced by each graphic's entrance / exit, and
// every piece of motion is placed on the command's moment (v_timing):
//
//   [data-in="<ms>"]   animates in (class bc-in) <ms> after the moment
//   [data-out="<ms>"]  animates out (class bc-out) <ms> after the moment
//   [data-loop]        a looping animation (pulse) — never shortened
//
// A command that arrives early waits (positive animation-delay); one
// that arrives late starts part way through (negative delay, never past
// the motion's length), so two renderers receiving the same command at
// different network delays show the same frame. Time-driven pieces
// (clocks, counters, bars) compute from the moment instead of "now".
// ===============================================================

import BaseGraphic, { truthy } from './_runtime.mjs';

const COMMON_CSS = `
  .ograf-stage { --bc-ease: cubic-bezier(.2, .8, .2, 1); --bc-ease-in: cubic-bezier(.6, 0, .8, .2); }
  .bc-frame { position: absolute; inset: var(--bc-safe, 5%); display: flex; box-sizing: border-box; }
  .bc-font { font-family: var(--ograf-font-family, Arial), 'Helvetica Neue', Helvetica, Arial, sans-serif; }
  .bc-hide { display: none !important; }
`;

const zoneFormats = new Map();

function zoneFormat(timeZone) {
  if (!zoneFormats.has(timeZone)) {
    zoneFormats.set(timeZone, new Intl.DateTimeFormat('en-GB', {
      timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }));
  }
  return zoneFormats.get(timeZone);
}

// HH:MM[:SS] of an epoch — in an IANA time zone when one is given and
// valid, else in the renderer's own zone ({ zone: 'local' }).
export function timeText(epoch, seconds, timeZone) {
  const d = new Date(epoch);
  const zone = String(timeZone || '').trim();
  if (zone) {
    try {
      const parts = zoneFormat(zone).formatToParts(d);
      const part = (type) => (parts.find((p) => p.type === type) || {}).value || '00';
      return { text: part('hour') + ':' + part('minute') + (seconds ? ':' + part('second') : ''), zone };
    } catch (e) { /* not a zone this engine knows */ }
  }
  const pad = (n) => String(n).padStart(2, '0');
  return { text: pad(d.getHours()) + ':' + pad(d.getMinutes()) + (seconds ? ':' + pad(d.getSeconds()) : ''), zone: 'local' };
}

export function easeOutCubic(p) {
  const x = Math.min(1, Math.max(0, p));
  return 1 - Math.pow(1 - x, 3);
}

class BroadcastGraphic extends BaseGraphic {
  constructor(type, css, html) {
    super();
    this.type = type;
    this.inMs = 800;     // the entrance: everything has landed by then
    this.outMs = 400;    // the exit of the [data-out] elements
    this.fadeMs = 200;   // the stage fades out over the end of the exit
    this.stepMs = 500;   // one step of a stepped graphic
    this.cut = false;    // true: in / out without motion, on the moment
    this.__raf = null;
    this.__index = 0;
    this.__clockOffset = 0;
    this.stage.innerHTML = `<style>${COMMON_CSS}${css}</style>${html}`;
    this.stage.style.opacity = '0';
  }

  // layout is the graphic's own (inside the safe area), not the theme's margins
  applyPosition() { if (this.stage) this.stage.style.margin = '0'; }

  all(sel) { return this.shadowRoot ? [...this.shadowRoot.querySelectorAll(sel)] : []; }

  // ---- fields --------------------------------------------------------
  val(key, fallback = '') {
    const v = this.__data[key];
    return v === undefined || v === null || String(v).trim() === '' ? fallback : v;
  }

  str(key, fallback = '') { return String(this.val(key, fallback)); }

  num(key, fallback, min = -Infinity, max = Infinity) {
    const n = parseFloat(String(this.val(key, fallback)).replace(',', '.'));
    return Math.min(max, Math.max(min, Number.isFinite(n) ? n : fallback));
  }

  flag(key, fallback = false) {
    const v = this.__data[key];
    if (v === undefined || v === null || v === '') return fallback;
    return truthy(v);
  }

  lines(key) {
    return String(this.val(key, '')).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }

  safeArea(key = 'safeArea', fallback = 5) {
    this.stage.style.setProperty('--bc-safe', this.num(key, fallback, 0, 20) + '%');
  }

  // a CSS url() for a file field (quotes / brackets can not break out)
  cssUrl(path) {
    const u = this.url(path);
    return u ? 'url("' + u.replace(/[ \t\n\r"'\\()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')) + '")' : 'none';
  }

  // ---- the moment ------------------------------------------------------
  // ms until the action's moment, kept within the motion it starts
  momentDelay(params, lengthMs) {
    return Math.round(Math.max(-Math.max(0, lengthMs), this.delayOf(params)));
  }

  // The show's clock: the server's wall clock when the command carried its
  // moment (every renderer shows the same second), else this renderer's.
  syncClock(params) {
    const t = params && params.v_timing;
    if (this.timingPolicy === 'ignore' || !t || !Number.isFinite(t.serverAt)) return;
    this.__clockOffset = t.serverAt - this.momentOf(params);
  }

  showTime() { return this.clock() + this.__clockOffset; }

  // ---- motion --------------------------------------------------------
  // (Re)start the CSS animation `cls` on els: classes off, one reflow,
  // back on — each delayed by the moment plus its own offset attribute.
  motion(els, cls, drop, delay, opts = {}) {
    const list = els.filter(Boolean);
    if (!list.length) return;
    list.forEach((el) => el.classList.remove(cls, ...drop));
    void this.stage.offsetWidth;
    list.forEach((el) => {
      const loop = el.hasAttribute('data-loop');
      const off = opts.cut && !loop ? 0 : (parseFloat(el.getAttribute(opts.attr || 'data-in')) || 0);
      el.style.animationDuration = (opts.skip || opts.cut) && !loop ? '0ms' : '';
      el.style.animationDelay = opts.skip ? '0ms' : Math.round(delay + off) + 'ms';
      el.classList.add(cls);
    });
  }

  enter(delay, opts = {}) {
    const cut = !!(opts.cut || this.cut);
    this.stage.classList.remove('ograf-out');
    this.all('[data-out]').forEach((el) => el.classList.remove('bc-out'));
    this.motion(this.all('[data-in]'), 'bc-in', ['bc-out'], delay, { skip: opts.skip, cut });
    const st = this.stage.style;
    st.transition = opts.skip ? 'none' : `opacity 1ms linear ${Math.max(0, Math.round(delay))}ms`;
    st.transform = 'none';
    st.opacity = '1';
    this.onEnter(delay, { skip: !!opts.skip, cut });
  }

  leave(delay, opts = {}) {
    const cut = !!(opts.cut || this.cut);
    this.stage.classList.add('ograf-out');
    this.motion(this.all('[data-out]'), 'bc-out', ['bc-in'], delay, { attr: 'data-out', skip: opts.skip, cut });
    const fade = cut ? 1 : Math.max(1, this.fadeMs);
    const at = cut ? delay : Math.max(-fade, delay + this.outMs - fade);
    const st = this.stage.style;
    st.transition = opts.skip ? 'none' : `opacity ${fade}ms linear ${Math.round(at)}ms`;
    st.opacity = '0';
  }

  // the runtime's own transition hooks land here too
  playIn(skip = false) { this.enter(this.__delay || 0, { skip }); }
  playOut() { this.leave(this.__delay || 0, {}); }

  // graphic hooks
  onEnter() { /* clocks / counters start */ }
  onLeft() { this.clearTicks(); this.stopFrames(); }
  step(/* index, delay, opts */) { /* stepped graphics */ }
  stepIndex() { return this.__index || 0; }

  async playAction(params) {
    const p = params || {};
    const skip = !!p.skipAnimation;
    const first = !this.__playing;
    if (first) {
      this.__playing = true;
      this.__startAt = this.momentOf(p);
      this.syncClock(p);
      this.__delay = skip ? 0 : this.momentDelay(p, this.inMs);
      this.enter(this.__delay, { skip });
    }
    const hasGoto = p.goto !== undefined && p.goto !== null && p.goto !== '';
    const hasDelta = p.delta !== undefined && p.delta !== null && p.delta !== '';
    // CONTINUE on a graphic on air (no goto / delta) is the next step
    if (hasGoto || hasDelta || !first) {
      const target = hasGoto ? parseInt(p.goto, 10) : this.stepIndex() + (hasDelta ? (parseInt(p.delta, 10) || 0) : 1);
      if (Number.isFinite(target)) this.step(target, skip ? 0 : this.momentDelay(p, this.stepMs), { skip, first });
    }
    return { statusCode: 200 };
  }

  async stopAction(params) {
    const p = params || {};
    const skip = !!p.skipAnimation;
    this.__playing = false;
    this.stopTimer();
    this.__delay = skip ? 0 : this.momentDelay(p, this.outMs);
    this.leave(this.__delay, { skip });
    // clocks and counters keep running until the graphic has left
    const gone = skip ? 0 : Math.max(0, this.__delay + this.outMs);
    if (gone > 0) this.after(gone, () => { if (!this.__playing) this.onLeft(); });
    else this.onLeft();
    return { statusCode: 200 };
  }

  async dispose() {
    this.stopFrames();
    return super.dispose();
  }

  // ---- tracked timers --------------------------------------------------
  after(ms, fn) {
    const id = setTimeout(() => {
      this.__timers = this.__timers.filter((t) => t !== id);
      fn();
    }, Math.max(0, ms));
    this.__timers.push(id);
    return id;
  }

  // fn(now) per animation frame until it returns true
  frames(fn) {
    this.stopFrames();
    const w = typeof window !== 'undefined' ? window : null;
    const raf = w && typeof w.requestAnimationFrame === 'function';
    const tick = () => {
      this.__raf = null;
      if (fn(this.clock())) return;
      this.__raf = raf ? { id: w.requestAnimationFrame(tick), raf: true } : { id: setTimeout(tick, 16), raf: false };
    };
    tick();
  }

  stopFrames() {
    if (!this.__raf) return;
    const w = typeof window !== 'undefined' ? window : null;
    if (this.__raf.raf && w) w.cancelAnimationFrame(this.__raf.id);
    else clearTimeout(this.__raf.id);
    this.__raf = null;
  }
}

export default BroadcastGraphic;
