// ===============================================================
// _runtime.mjs — OGraf shared OGraf runtime (BaseGraphic)
//
// Every generated OGraf module (TASK 77) extends this class. It supplies
// the horizontal concerns the ~80 cue types share:
//   - theme resolver   (OGraf baseThemes -> :host CSS custom props)
//   - position overlay (bl/tr/mc/... -> flex layout utility)
//   - transition engine(slide/fade/... -> playAction/stopAction)
//   - timer face       (countdown/countup/clock, painted from anchors)
//   - media helpers    (video/audio surface, deck steps)
//   - data intake      (updateAction({data}) + setData(items))
//   - dispose hygiene  (clears ALL timers/listeners/observers)
//
// The render body lives in each concrete module; everything else is here.
//
// Importable both by the OGraf host and (for a native ProCue fallback) the
// ProCue renderer: it is a plain ES module that extends HTMLElement, with no
// top-level side effects beyond defining helper data.
// ===============================================================

import THEMES from './_themes.mjs';

// ----------------------------------------------------------------
// OGraf scale (decoded from the OGraf Tailwind build, vw-based so
// graphics scale with the stage and not the device pixel size).
// ----------------------------------------------------------------

// Font sizes (vw). The theme `h1/h2/h3.size` tokens map to these.
const FONT_SIZES = {
  xs: 0.75, sm: 0.875, base: 1, lg: 1.125, xl: 1.25,
  '2xl': 1.5, '3xl': 1.875, '4xl': 2.25, '5xl': 3,
};
for (let n = 6; n <= 15; n += 1) FONT_SIZES[n + 'xl'] = n - 2;

// Spacing tokens: `s{N}` -> (N/2)vw (padding/margin/width/height).
function spacing(token, fallback) {
  if (token === undefined || token === null) return fallback;
  const s = String(token);
  if (s === 'none' || s === 'auto') return s === 'auto' ? 'auto' : '0';
  const n = parseInt(s.replace(/^s/, ''), 10);
  if (isNaN(n)) return fallback;
  return (n / 2) + 'vw';
}

// Border-radius tokens (`rounding`).
const ROUNDING = {
  snone: '0', sxs: '0.5vw', ssm: '1vw', sbase: '2vw',
  smd: '3vw', slg: '4vw', sxl: '10vw', sfull: '100%',
};

// Theme font-size tokens carry an `s` prefix in the theme object
// (h1.size = "s5xl") which FONT_SIZES is keyed without.
function fontSizeToken(token) {
  if (token === undefined || token === null) return undefined;
  const s = String(token);
  return s.charAt(0) === 's' ? s.slice(1) : s;
}

// Border sides are a 4-char string in OGraf ("0010"), read in OGraf's
// own order: index 0=top, 1=bottom, 2=left, 3=right (verified from the
// OGraf renderer bundle borderTop/BorderBottom/borderLeft/borderRight).
const SIDE_BY_IDX = ['top', 'bottom', 'left', 'right'];

// Weight token: theme `bold` is the string "true"/"false".
function boolish(v) {
  if (typeof v === 'boolean') return v;
  return String(v).toLowerCase() === 'true';
}

// ---- generic helpers (exported for module reuse) ------------------

export function toUrl(path) {
  const p = String(path || '').trim();
  if (!p) return '';
  if (/^(https?:)?\/\//.test(p)) return p;
  if (p.startsWith('/')) return p;
  return '/' + p;
}

export function toNum(v, fallback, min) {
  const n = parseFloat(v);
  if (isNaN(n)) return fallback;
  return min !== undefined ? Math.max(min, n) : n;
}

export function truthy(v) {
  if (typeof v === 'boolean') return v;
  return String(v) === '1' || String(v).toLowerCase() === 'true';
}

// The item editor stores multi-select values (filelist arrays) as a JSON
// array string; tolerate comma-separated and single paths too.
export function parseList(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  const s = String(v).trim();
  if (!s || s === '[]') return [];
  try {
    const arr = JSON.parse(s);
    if (Array.isArray(arr)) return arr.map(String).filter(Boolean);
  } catch (e) { /* fall through */ }
  if (s.includes(',')) return s.split(',').map((x) => x.trim()).filter(Boolean);
  return [s];
}

// ---- command timing (v_timing) ---------------------------------------
// Every action the renderer calls may carry `v_timing` (OGraf vendor
// parameter, static/js/command_timing.js): `at` is the moment the action
// takes effect in the performance.now() / requestAnimationFrame time base,
// `atEpoch` the same moment in Date.now() time. timingDelay(params) → ms
// until that moment; negative = the command arrived late by that much
// (start part way through); 0 = no timing given.
export function timingDelay(params, clockNow) {
  const t = params && params.v_timing;
  if (!t || typeof t.at !== 'number' || !isFinite(t.at)) return 0;
  const nowMs = clockNow ? clockNow() : (typeof performance !== 'undefined' ? performance.now() : Date.now());
  return Math.max(-60000, Math.min(60000, t.at - nowMs));
}

// ---- position map ---------------------------------------------------
// OGraf `position` (from the item) is a 2-char code bl/tr/mc/...; base
// theme `position.x/y` are start/center/end. Both combine into the
// :host flex layout.
const POS_CODES = {
  tl: { x: 'flex-start',  y: 'flex-start' },
  tc: { x: 'center',      y: 'flex-start' },
  tr: { x: 'flex-end',    y: 'flex-start' },
  ml: { x: 'flex-start',  y: 'center' },
  mc: { x: 'center',      y: 'center' },
  mr: { x: 'flex-end',    y: 'center' },
  bl: { x: 'flex-start',  y: 'flex-end' },
  bc: { x: 'center',      y: 'flex-end' },
  br: { x: 'flex-end',    y: 'flex-end' },
  full: { x: 'stretch',   y: 'stretch', full: true },
};

// Transition directions -> CSS transform offsets (vw of the stage size);
// the same values OGraf's slide transitions use.
const TRANSITION_OFFSET = {
  slide_from_left: 'translateX(-100%)',
  slide_from_right: 'translateX(100%)',
  slide_from_top: 'translateY(-100%)',
  slide_from_bottom: 'translateY(100%)',
};

const TRANSITION_EASE = {
  'in-out': 'ease-in-out', in: 'ease-in', out: 'ease-out',
  linear: 'linear',
};

// Shared chrome CSS injected into every ograf shadow root (TASK 80). The
// concrete modules build their own structure on .ograf-stage reusing these
// themed classes, which read the :host CSS vars supplied by the theme
// resolver. CSS custom properties inherit across the shadow boundary, so
// var(--ograf-*) here resolves against the values __applyTheme set on :host.
const BASE_CSS = `
  .ograf-card {
    background-image: var(--ograf-bg-image, none);
    background-color: var(--ograf-bg-color, #111);
    padding: var(--ograf-paddingY, 0) var(--ograf-paddingX, 0);
    border-radius: var(--ograf-rounding, 0);
    border-style: var(--ograf-border-style, solid);
    border-color: var(--ograf-border-color, #777);
    border-width: calc(var(--ograf-border-size, .5vw) * var(--ograf-border-top, 0))
                  calc(var(--ograf-border-size, .5vw) * var(--ograf-border-right, 0))
                  calc(var(--ograf-border-size, .5vw) * var(--ograf-border-bottom, 0))
                  calc(var(--ograf-border-size, .5vw) * var(--ograf-border-left, 0));
    width: var(--ograf-bg-width, auto);
    height: var(--ograf-bg-height, auto);
    box-sizing: border-box;
    max-width: 100%;
  }
  .ograf-h1 {
    font-family: var(--ograf-font-family, Arial);
    font-size: var(--ograf-h1-size, 3vw);
    color: var(--ograf-h1-color, #fff);
    font-weight: var(--ograf-h1-bold, normal);
    font-style: var(--ograf-h1-italic, normal);
    text-decoration: var(--ograf-h1-underline, none);
    line-height: var(--ograf-h1-leading, 1.1);
    margin: 0;
  }
  .ograf-h2 {
    font-family: var(--ograf-font-family, Arial);
    font-size: var(--ograf-h2-size, 1.5vw);
    color: var(--ograf-h2-color, #ccc);
    font-weight: var(--ograf-h2-bold, normal);
    font-style: var(--ograf-h2-italic, normal);
    text-decoration: var(--ograf-h2-underline, none);
    line-height: var(--ograf-h2-leading, 1.2);
    margin: 0;
  }
  .ograf-h3 {
    font-family: var(--ograf-font-family, Arial);
    font-size: var(--ograf-h3-size, .875vw);
    color: var(--ograf-h3-color, #333);
    font-weight: var(--ograf-h3-bold, normal);
    font-style: var(--ograf-h3-italic, normal);
    text-decoration: var(--ograf-h3-underline, none);
    line-height: var(--ograf-h3-leading, 1.3);
    margin: 0;
  }
  .ograf-aligned { text-align: var(--ograf-pos-textAlign, left); }
  .ograf-scrim {
    background-image: var(--ograf-bg-image, none);
    background-color: var(--ograf-bg-color, #111);
    border-radius: var(--ograf-rounding, 0);
    padding: var(--ograf-paddingY, 0) var(--ograf-paddingX, 0);
  }
`;

// ---- the graphic base class ----------------------------------------

class BaseGraphic extends HTMLElement {
  constructor() {
    super();
    // Private mutable per-instance state (TASK 80: no shared module state).
    this.__data = {};
    this.__rundownData = null;
    this.__theme = null;      // resolved, merged theme object
    this.__cssVars = {};      // computed :host custom properties
    this.__position = 'mc';
    this.__transition = null; // { type, duration, ease }
    this.__playing = false;
    this.__timers = [];
    this.__listeners = [];
    this.__mediaEl = null;

    this.attachShadow({ mode: 'open' });

    // Base chrome: the host is a full-stage flex wrapper; the position
    // overlay (.ograf-stage) holds the concrete module DOM (append to
    // this.stage). This keeps position/theme/transition centralised.
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; width: 100%; height: 100%;
                box-sizing: border-box; overflow: hidden; }
        .ograf-stage {
          position: absolute; inset: 0; box-sizing: border-box;
          display: flex; align-items: center; justify-content: center;
          transition: transform 0s ease, opacity 0s ease;
          will-change: transform, opacity;
        }
        /* The out state must actually hide: a freshly loaded graphic has this
           class and no inline style yet, so without this rule it renders. */
        .ograf-out { opacity: 0; }
        .ograf-empty {
          color: rgba(255,255,255,.45); font: 16px/1.2 Arial, sans-serif;
          letter-spacing: .05em; text-transform: uppercase;
        }
      </style>
      <div class="ograf-stage"><div class="ograf-empty">No data</div></div>`;
    this.stage = this.shadowRoot.querySelector('.ograf-stage');
    // Start hidden (out) so the first playAction animates the entrance in.
    this.stage.classList.add('ograf-out');
    // Shared chrome CSS (TASK 80) so concrete modules only build their own
    // structure + a small per-type <style>, reusing these themed classes.
    const baseStyle = document.createElement('style');
    baseStyle.textContent = BASE_CSS;
    this.shadowRoot.appendChild(baseStyle);
  }

  // Shorthand for querying inside the shadow root.
  q(sel) { return this.shadowRoot && this.shadowRoot.querySelector(sel); }

  // ---- command timing ------------------------------------------------
  // A graphic follows each action's moment (`v_timing`) by default: its
  // transition waits for it, or starts part way through when late. Set
  // `this.timingPolicy = 'ignore'` to act on arrival instead.
  delayOf(params) {
    if (this.timingPolicy === 'ignore') return 0;
    return timingDelay(params);
  }

  // Resolve at the action's moment (at once when it is due or late).
  waitFor(params) {
    const ms = this.delayOf(params);
    if (ms <= 0) return Promise.resolve(ms);
    return new Promise((resolve) => setTimeout(() => resolve(0), ms));
  }

  // The moment as a Date.now() epoch (timers count from it), else now.
  momentOf(params) {
    const t = params && params.v_timing;
    if (this.timingPolicy !== 'ignore' && t && typeof t.atEpoch === 'number' && isFinite(t.atEpoch)) return t.atEpoch;
    return this.clock();
  }

  // Parse a value that may be a JSON-array string (checklist/ticker/score
  // items, multi-select filelists) into an array. Tolerates a plain string.
  list(v) {
    if (Array.isArray(v)) return v;
    if (v === null || v === undefined) return [];
    if (typeof v === 'string') {
      const s = v.trim();
      if (!s || s === '[]') return [];
      try { const a = JSON.parse(s); if (Array.isArray(a)) return a; } catch (e) { /* not json */ }
    }
    return [v];
  }

  // Normalise a file/asset path or URL to a renderable src (the renderer
  // resolves leading-slash asset paths against the session's ASSETS root).
  url(p) {
    const s = String(p == null ? '' : p).trim();
    if (!s) return '';
    if (/^(https?:)?\/\//.test(s) || s.startsWith('/')) return s;
    return '/' + s;
  }

  // Lightweight bookkeeping interval (deck/auto-advance/etc.). Registered in
  // __timers so dispose() clears it; modules may also call clearTicks() in a
  // custom stopAction.
  every(ms, fn) {
    const id = setInterval(fn, ms);
    this.__timers.push(id);
    return id;
  }

  // Stop every interval started via every() (deck auto-advance etc.) and
  // drop them from the tracker. setInterval returns a Timeout object in
  // Node (used by the jsdom tests) and a number in browsers, so clear all
  // tracked handles regardless of type.
  clearTicks() {
    const remaining = [];
    for (const t of this.__timers) {
      try { clearInterval(t); } catch (e) { remaining.push(t); }
    }
    this.__timers = remaining;
  }

  // ================================================================
  // OGraf instance interface (called by the host / ograf_functions.js)
  // The concrete module may override each via `super.load(...)` etc.
  // ================================================================

  async load(params) {
    if (!params || params.renderType !== 'realtime') {
      throw new Error('Only realtime rendering is supported by this graphic');
    }
    this.__rundownData = params.rundownData || null;
    this.setData((params.data || {}));
    // The host calls updateAction + playAction right after load; we only
    // establish chrome here (the stage stays in its initial ograf-out state
    // so playAction animates the entrance in).
    return { statusCode: 200 };
  }

  // Live update — apply new field/theme values without a full reload.
  async updateAction(params) {
    const data = (params && params.data) || {};
    // new values show at the action's moment (a short wait at most)
    const ahead = this.delayOf(params);
    if (ahead > 0 && ahead <= 5000) await this.waitFor(params);
    // A theme pushed with the data replaces the rundown theme for this
    // instance (re-resolved so the computed CSS vars refresh).
    if (params && params.theme !== undefined) this.__themeOverride = params.theme;
    if (params && params.theme === undefined && !this.__rundownData && params.rundownData) {
      this.__rundownData = params.rundownData;
    }
    this.setData(data);
    return { statusCode: 200 };
  }

  // Transition in. `goto/delta` also drive deck stepping for stepped
  // types (customActions / playAction goto).
  async playAction(params) {
    const p = params || {};
    if (!this.__playing) this.__startAt = this.momentOf(p);   // timers count from the take's moment
    this.__playing = true;
    this.__delay = p.skipAnimation ? 0 : this.delayOf(p);
    this.playIn(!!p.skipAnimation);   // OGraf skipAnimation: land in the final state
    if (p.goto !== undefined && p.goto !== null) {
      this.goTo(parseInt(p.goto, 10));
    } else if (p.delta !== undefined && p.delta !== null) {
      this.goTo(this.__index + (parseInt(p.delta, 10) || 0));
    }
    return { statusCode: 200 };
  }

  // Transition out and release the timer handle.
  async stopAction(params) {
    const p = params || {};
    this.__playing = false;
    this.stopTimer();
    this.__delay = p.skipAnimation ? 0 : this.delayOf(p);
    this.playOut();
    return { statusCode: 200 };
  }

  async dispose() {
    this.stopTimer();
    this.clearMedia();
    this.__playing = false;
    this.__timers.forEach((t) => { try { clearInterval(t); } catch (e) { /* ignore */ } });
    this.__timers = [];
    this.__listeners.forEach((l) => {
      try { l.target.removeEventListener(l.type, l.fn, l.opts); } catch (e) { /* ignore */ }
    });
    this.__listeners = [];
    this.__deck = [];
    this.__data = {};
    if (this.shadowRoot) this.shadowRoot.innerHTML = '';
    return { statusCode: 200 };
  }

  // ================================================================
  // Data intake
  // ================================================================

  // Store data + theme, re-resolve CSS vars, then let the module paint.
  setData(data) {
    this.__data = Object.assign({}, this.__data, (data || {}));
    this.resolveTheme();
    this.applyPosition();
    this.render(data || {});
    return this.__data;
  }

  // `get(key, fallback)` — read a resolved field value.
  get(key, fallback) {
    const v = this.__data[key];
    return v === undefined || v === null ? fallback : v;
  }

  // The module overrides render() to paint its shadow DOM from
  // this.__data and the CSS vars on :host.
  render() { /* no-op base */ }

  // Deck stepping hook — for stepped types (slideshow, ticker, ...).
  goTo(/* index */) { /* no-op base */ }

  // ================================================================
  // Theme resolver (TASK 79 parity)
  //   rundownData.theme is an object of OGraf baseTheme shape, OR a
  //   string id resolved by the generator/runtime into _themes.json.
  //   The resolved object is merged over a sane default and emitted as
  //   :host CSS custom properties.
  // ================================================================

  resolveTheme() {
    let theme = this.__themeOverride || (this.__rundownData && this.__rundownData.theme);
    // Allow a theme id (string) -> look up in the embedded _themes data.
    if (typeof theme === 'string') {
      theme = (THEMES && THEMES[theme]) || null;
    }
    if (!theme || typeof theme !== 'object') theme = {};
    this.__theme = mergeTheme(DEFAULT_THEME, theme, this.type);
    this.__cssVars = themeToCssVars(this.__theme, this.__theme._type || this.type);
    this.__transition = this.__theme.transition || null;
    this.__applyTheme();
    return this.__theme;
  }

  __applyTheme() {
    if (!this.shadowRoot) return;
    const host = this; // :host style via instance style property
    const s = host.style;
    for (const k of Object.keys(this.__cssVars)) {
      s.setProperty(k, this.__cssVars[k]);
    }
  }

  // Position overlay — positioned by the item `position` code and the
  // theme's position margins/alignment.
  applyPosition() {
    if (!this.stage) return;
    const code = this.get('position', this.__position) || 'mc';
    const pos = POS_CODES[code] || POS_CODES.mc;
    const st = this.stage.style;
    st.alignItems = pos.y || 'center';
    st.justifyContent = pos.x || 'center';
    if (pos.full) {
      st.width = '100%'; st.height = '100%';
    }
    // margins from theme
    const t = this.__theme;
    if (t && t.position) {
      if (t.position.marginX !== undefined) st.marginTop = st.marginBottom = spacing(t.position.marginY, undefined) || '0';
      if (t.position.marginY !== undefined) st.marginLeft = st.marginRight = spacing(t.position.marginX, undefined) || '0';
      const ta = t.position.textAlign;
      if (ta && this.stage) st.textAlign = ta;
    }
  }

  // ================================================================
  // Transition engine
  // ================================================================

  playIn(skipAnimation = false) {
    if (!this.stage) return;
    this.stage.classList.remove('ograf-out');
    this.__setTransition('0');
    if (skipAnimation) this.stage.style.transition = 'none';
  }

  playOut() {
    if (!this.stage) return;
    this.stage.classList.add('ograf-out');
    this.__setTransition('0');
  }

  __setTransition() {
    const tr = this.__transition || {};
    const type = tr.type || 'fade';
    const durMs = (parseInt(tr.duration, 10) || 1000);
    const ease = TRANSITION_EASE[tr.ease] || 'ease';
    const off = TRANSITION_OFFSET[type];
    if (!this.stage) return;
    const st = this.stage.style;
    // on the action's moment: wait for it, or start part way through
    const delay = Math.round(Math.max(-durMs, this.__delay || 0));
    st.transition = `transform ${durMs}ms ${ease} ${delay}ms, opacity ${durMs}ms ${ease} ${delay}ms`;
    if (this.stage.classList.contains('ograf-out')) {
      if (off) { st.transform = off; st.opacity = '1'; }
      else { st.transform = 'none'; st.opacity = '0'; }
    } else {
      st.transform = 'none';
      st.opacity = '1';
    }
  }

  // ================================================================
  // Timer face (TASK 82)
  //   The face is stateless between pokes: startTimerFace repaints it from
  //   the item's wall-clock anchors (see below). `clock()` is the injectable
  //   time source (ms; defaults to Date.now).
  // ================================================================

  clock() { return Date.now(); }

  // Kept for the base lifecycle (stopAction/dispose) and the broadcast
  // pack. There is no parallel countdown engine any more: the face owns
  // its own ticker, registered through every() and cleared by clearTicks().
  stopTimer() { this.__timer = null; }

  // Module hook: called at the end of every timer-face paint with the raw
  // remaining/elapsed ms (negative allowed) and the timer kind.
  onTimerPaint(/* ms, kind */) { /* no-op base */ }

  // ============================================================
  // Timer display helpers (TASK 82)
  //   Moment-duration-format-like token renderer shared by the C
  //   bucket timer modules: HH/hours, m/minutes, s/seconds with
  //   optional 2-digit padding and leading-unit trimming.
  // ============================================================

  // Format a positive elapsed/remaining ms as a duration string in
  // the OGraf `format` token vocabulary (HH:mm:ss | mm:ss | ss ...).
  fmtDuration(ms, format) {
    const total = Math.max(0, Math.ceil((ms || 0) / 1000));
    const f = String(format || 'HH:mm:ss');
    const trim = truthy(this.get('trim'));
    const h = Math.floor(total / 3600);
    // OGraf/moment-duration semantics: with an hours token present, m is the
    // minutes part (0-59); without one, m is TOTAL minutes (22h -> 1320:00).
    const m = f.includes('H')
      ? Math.floor((total % 3600) / 60)
      : Math.floor(total / 60);
    const s = total % 60;
    const vals = { H: h, m: m, s: s };
    const keys = ['H', 'm', 's'].filter((k) => f.includes(k));
    const pad2 = (n) => String(n).padStart(2, '0');
    let out = keys.map((k, i) => {
      const v = vals[k];
      if (trim && v === 0 && i < keys.length - 1) return '';
      return f.includes(k + k) ? pad2(v) : String(v);
    }).filter(Boolean).join(':');
    return out === '' ? '0' : out;
  }

  // Format a wall-clock epoch (ms) as a time-of-day string in the
  // same token vocabulary, honouring an optional timezoneOffset
  // (hours) field.
  fmtClock(ms, format) {
    const off = parseFloat(this.get('timezoneOffset', ''));
    const d = new Date((ms || 0) + (isNaN(off) ? 0 : off * 3600 * 1000));
    const pad2 = (n) => String(n).padStart(2, '0');
    const h = pad2(d.getHours());
    const m = pad2(d.getMinutes());
    const s = pad2(d.getSeconds());
    const f = String(format || 'HH:mm:ss');
    return f.replace('HH', h).replace('mm', m).replace('ss', s)
      .replace('H', h).replace('m', m).replace('s', s);
  }

  // ============================================================
  // Timer face repaint (TASK 82)
  //   Shared repaint engine for ALL C-bucket timer modules. ProCue is
  //   the source of truth: it writes the canonical wall-clock anchors
  //   (state/startedAt/endAt/pausedTimeLeft/duration/startOffset/
  //   endTime/endTimestamp) onto the item fields and pushes them via
  //   updateAction. This method reads those anchors and repaints a
  //   `.ograf-time` element every 250 ms — the module itself is
  //   stateless between pokes (no drift). `kind` is one of:
  //     time_of_day | to_time_of_day | countdown | countup
  //   Determined per module by the timerType field or the fixed type.
  // ============================================================
  startTimerFace(kind) {
    this.clearTicks();
    const paint = () => {
      const el = this.q('.ograf-time');
      if (!el) return;
      const d = this.__data || {};
      const now = this.clock();
      const k = kind || 'countdown';
      const pre = d.pre !== undefined ? d.pre : this.get('pre', '');
      const fmt = d.format !== undefined ? d.format : this.get('format', 'HH:mm:ss');
      // ProCue convention (CueRow: startedAt = nowMs() at GO): the face anchors
      // its start at play time. Modules call startTimerFace BEFORE
      // super.playAction, so !__playing exactly marks the play edge; live
      // updateAction pokes (__playing true) must NOT shift the running anchor.
      if (!this.__playing) this.__anchorStart = undefined;
      if (k === 'time_of_day') {
        const t = (d.timeLeft && d.timeLeft > 0) ? d.timeLeft : now;
        el.textContent = (pre || '') + this.fmtClock(t, fmt);
        if (typeof this.onTimerPaint === 'function') this.onTimerPaint(0, k);
        return;
      }
      let ms = 0;
      if (k === 'to_time_of_day') {
        const endTs = tsToMs(d.endTimestamp !== undefined ? d.endTimestamp
          : (d.endTime ? hmsToEpoch(d.endTime, now) : undefined));
        ms = endTs !== undefined ? endTs - now : 0;
      } else if (k === 'countup') {
        const startedAt = tsToMs(d.startedAt);
        if (startedAt !== undefined) this.__anchorStart = undefined;
        else if (this.__anchorStart === undefined) this.__anchorStart = now; // anchor once at play
        const startMs = startedAt !== undefined ? startedAt : this.__anchorStart;
        const off = msFromHMS(d.startOffset);
        ms = (d.pausedTimeElapsed ? d.pausedTimeElapsed + off : (now - startMs) + off);
      } else { // countdown
        const endAt = tsToMs(d.endAt);
        const dur = msFromHMS(d.duration) || parseFloat(d.duration) || parseFloat(d.durationMS) || 0;
        let v;
        if (d.state === 'paused' && d.pausedTimeLeft) { v = d.pausedTimeLeft; this.__anchorStart = undefined; }
        else if (endAt !== undefined) v = endAt - now;
        else {
          const startedAt = tsToMs(d.startedAt);
          if (startedAt !== undefined) this.__anchorStart = undefined;
          else if (this.__anchorStart === undefined) this.__anchorStart = now; // anchor once at play
          const base = startedAt !== undefined ? startedAt : this.__anchorStart;
          v = dur - (now - base);
        }
        ms = v;
      }
      // past zero: 'hold' stays at zero, 'negative' shows the overrun
      // (fmtDuration formats a magnitude — the sign is added here)
      const neg = this.get('onEnd', '') === 'negative';
      const over = ms < 0;
      el.textContent = (pre || '') + (over && neg ? '-' : '')
        + this.fmtDuration(over ? (neg ? -ms : 0) : ms, fmt);
      if (typeof this.onTimerPaint === 'function') this.onTimerPaint(ms, k);
    };
    paint();
    this.every(250, paint);
    return this;
  }

  // ================================================================
  // Media helpers (TASK 81)
  // ================================================================

  // Build an HTML5 media element bound to a source and tracked for
  // clearMedia(). Audio plays through a <video> as well: a renderer page
  // has no user gesture, and Chrome lets a muted <video> start and then
  // unmute (playMedia's fallback) but refuses a muted <audio> outright, so
  // an audio cue would stay silent at 0:00. The element carries its kind
  // in data-kind; an audio one is never shown.
  makeMedia(kind, src, autoplay) {
    this.clearMedia();
    const el = document.createElement('video');
    el.dataset.kind = kind === 'audio' ? 'audio' : 'video';
    if (kind === 'audio') el.style.display = 'none';
    el.src = toUrl(src);
    if (autoplay) {
      el.autoplay = true;
      el.muted = kind !== 'audio';
      el.playsInline = true;
    }
    el.controls = false;
    this.__mediaEl = el;
    return el;
  }

  setMediaVolume(v) {
    if (this.__mediaEl) this.__mediaEl.volume = toNum(v, 1, 0) / 100;
  }

  clearMedia() {
    if (this.__mediaEl) {
      try {
        this.__mediaEl.pause && this.__mediaEl.pause();
        this.__mediaEl.src = '';
        this.__mediaEl.remove();
      } catch (e) { /* ignore */ }
      this.__mediaEl = null;
    }
  }

  // ---- listener bookkeeping (dispose must remove everything) -------
  on(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    this.__listeners.push({ target, type, fn, opts });
  }
}

// ---- theme helpers -------------------------------------------------

// Sane default so a module renders acceptably with NO theme.
const DEFAULT_THEME = {
  font: { family: 'Arial' },
  h1: { font: 'Arial', color: '#F5F5F5', size: 's5xl', bold: 'true' },
  h2: { font: 'Arial', color: '#CCCCCC', size: 's2xl', bold: 'true' },
  h3: { font: 'Arial', color: '#333', size: 'ssm' },
  background: {
    color: '#111111', gradient: false, degrees: '0', color2: '#111111',
    paddingX: 's2', paddingY: 's1', width: 'auto', height: 'auto', rounding: 'sxs',
  },
  border: { enabled: false, sides: '0000', size: '.5', style: 'solid', color: '#777' },
  position: { x: 'center', y: 'center', marginX: 's2', marginY: 's2', textAlign: 'left' },
  transition: { type: 'slide', duration: '1000', ease: 'in-out' },
};

function mergeTheme(base, over, type) {
  const merged = deepMerge(base, over);
  // Per-type overrides (theme.overrides.<type>): the value is a map of
  // opaque theme-variant ids ('1234', '4321', ...) each carrying the
  // { name, position, transition, background, h1, h2, font } aspects.
  // Merge the FIRST variant (deterministic default) unless the item data
  // explicitly names one (this.__data.themeVariant, not yet used).
  const overrides = (over && over.overrides && over.overrides[type]) || null;
  if (overrides) {
    const optKeys = Object.keys(overrides);
    const chosen = optKeys[0];
    const opt = overrides[chosen];
    if (opt && typeof opt === 'object') {
      for (const aspect of Object.keys(opt)) {
        if (aspect === 'name') continue;
        merged[aspect] = deepMerge(merged[aspect] || {}, opt[aspect]);
      }
    }
  }
  merged._type = type;
  return merged;
}

function deepMerge(base, over) {
  if (over === undefined || over === null) return base;
  if (typeof base !== 'object' || typeof over !== 'object') return over;
  const out = {};
  for (const k of Object.keys(base || {})) out[k] = base[k];
  for (const k of Object.keys(over)) {
    const b = base && base[k];
    const o = over[k];
    out[k] = (typeof b === 'object' && typeof o === 'object' && !Array.isArray(b) && !Array.isArray(o))
      ? deepMerge(b, o) : (o === undefined ? b : o);
  }
  return out;
}

// Map a resolved theme object to :host CSS custom properties matching
// the OGraf theme semantics.
function themeToCssVars(theme, type) {
  const vars = {};
  const h = theme.h1 || {}, h2 = theme.h2 || {}, h3 = theme.h3 || {};
  const bg = theme.background || {}, bd = theme.border || {}, pos = theme.position || {};
  const font = theme.font || {};

  const fam = font.family || 'Arial';
  vars['--ograf-font-family'] = fam;
  const sizeVar = (title, s) => {
    const tok = fontSizeToken(s);
    const raw = s !== undefined ? s : undefined;
    const v = FONT_SIZES[tok] !== undefined ? FONT_SIZES[tok] + 'vw' : raw;
    if (v !== undefined) vars['--ograf-' + title + '-size'] = v;
  };
  sizeVar('h1', h.size); sizeVar('h2', h2.size); sizeVar('h3', h3.size);
  if (h.color !== undefined) vars['--ograf-h1-color'] = h.color;
  if (h2.color !== undefined) vars['--ograf-h2-color'] = h2.color;
  if (h3.color !== undefined) vars['--ograf-h3-color'] = h3.color;
  for (const [title, o] of [['h1', h], ['h2', h2], ['h3', h3]]) {
    const b = o.bold; if (b !== undefined) vars[`--ograf-${title}-bold`] = boolish(b) ? 'bold' : 'normal';
    const it = o.italic; if (it !== undefined) vars[`--ograf-${title}-italic`] = boolish(it) ? 'italic' : 'normal';
    const ul = o.underline; if (ul !== undefined) vars[`--ograf-${title}-underline`] = boolish(ul) ? 'underline' : 'none';
    if (o.leading !== undefined) vars[`--ograf-${title}-leading`] = spacing(o.leading, undefined);
  }

  // background
  if (bg.color !== undefined) vars['--ograf-bg-color'] = bg.color;
  if (bg.color2 !== undefined) vars['--ograf-bg-color2'] = bg.color2;
  const grad = boolish(bg.gradient);
  vars['--ograf-bg-gradient'] = grad ? '1' : '0';
  if (bg.degrees !== undefined) vars['--ograf-bg-degrees'] = String(bg.degrees);
  vars['--ograf-bg-image'] = gradientImage(bg);
  if (bg.paddingX !== undefined) vars['--ograf-paddingX'] = spacing(bg.paddingX, '0');
  if (bg.paddingY !== undefined) vars['--ograf-paddingY'] = spacing(bg.paddingY, '0');
  if (bg.width !== undefined) vars['--ograf-bg-width'] = spacing(bg.width, 'auto');
  if (bg.height !== undefined) vars['--ograf-bg-height'] = spacing(bg.height, 'auto');
  const round = ROUNDING[bg.rounding] !== undefined ? ROUNDING[bg.rounding] : (bg.rounding || '0');
  vars['--ograf-rounding'] = round;

  // border — 4-side matrix
  vars['--ograf-border-enabled'] = boolish(bd.enabled) ? '1' : '0';
  vars['--ograf-border-size'] = (bd.size !== undefined ? bd.size : '.5') + (isNaN(parseFloat(bd.size)) ? '' : 'vw');
  vars['--ograf-border-style'] = bd.style || 'solid';
  vars['--ograf-border-color'] = bd.color || '#777';
  vars['--ograf-border-radius'] = round;
  const sides = String(bd.sides || '0000');
  for (let i = 0; i < 4; i += 1) {
    const side = SIDE_BY_IDX[i];
    vars['--ograf-border-' + side] = (sides[i] === '1') ? '1' : '0';
  }

  // position
  vars['--ograf-pos-x'] = pos.x || 'center';
  vars['--ograf-pos-y'] = pos.y || 'center';
  vars['--ograf-pos-marginX'] = spacing(pos.marginX, '0');
  vars['--ograf-pos-marginY'] = spacing(pos.marginY, '0');
  vars['--ograf-pos-textAlign'] = pos.textAlign || 'left';

  // transition (consumed by the transition engine)
  if (theme.transition) {
    vars['--ograf-transition-type'] = theme.transition.type || 'fade';
    vars['--ograf-transition-duration'] = (theme.transition.duration || '1000') + 'ms';
    vars['--ograf-transition-ease'] = TRANSITION_EASE[theme.transition.ease] || 'ease';
  }
  return vars;
}

function gradientImage(bg) {
  const c1 = bg.color || 'transparent';
  if (!boolish(bg.gradient)) return 'none';
  const c2 = bg.color2 || c1;
  const deg = bg.degrees !== undefined ? parseFloat(bg.degrees) : 0;
  return isNaN(deg) ? `linear-gradient(0deg, ${c1} 0%, ${c2} 100%)`
    : `linear-gradient(${deg}deg, ${c1} 0%, ${c2} 100%)`;
}

// ---- small time helpers --------------------------------------------

// "HH:MM:SS" (and some "MM:SS") -> ms; empty/NaN -> 0.
export function msFromHMS(str) {
  if (str === undefined || str === null) return 0;
  if (typeof str === 'number') return str;
  const parts = String(str).split(':').map((x) => parseInt(x, 10));
  if (parts.some((x) => isNaN(x))) return 0;
  let ms = 0, mult = 1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    ms += parts[i] * mult;
    mult *= 60;
  }
  return ms * 1000;
}

// Accepts a ms number or an ISO-ish timestamp string -> ms epoch.
function tsToMs(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number') return v;
  const n = parseFloat(v);
  if (!isNaN(n)) return n;
  const d = new Date(v);
  return isNaN(d.getTime()) ? undefined : d.getTime();
}

// "HH:mm:ss" (wall-clock time-of-day) -> the next epoch in ms with
// that clock time, anchored to `now`'s date. If the target clock time
// has already passed today, roll forward to tomorrow (the OGraf to-time-
// of-day semantics).
function hmsToEpoch(str, now) {
  const parts = String(str || '').split(':').map((x) => parseInt(x, 10));
  if (parts.length < 2 || parts.slice(0, 3).some((x) => isNaN(x))) return undefined;
  const base = new Date(now);
  base.setHours(parts[0], parts[1], parts[2] || 0, 0);
  let t = base.getTime();
  if (t <= now) t += 24 * 60 * 60 * 1000; // rollover to next day
  return t;
}

export default BaseGraphic;
