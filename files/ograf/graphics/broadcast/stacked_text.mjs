// ===============================================================
// stacked_text.mjs — STACKED TEXT (broadcast pack)
//
// The "Pure CSS Text Animation" (https://codepen.io/alvarotrigo/pen/gOJRYRz)
// as an OGraf graphic. Big uppercase lines sit in a stack, each in its own
// masking box: a line drops in from above the mask, holds, and on the way
// out falls through the bottom. The last line carries the pen's yellow
// accent, and the bottom line leads, like the pen's staggered spans.
//
// The motion runs on the three edges a show actually uses:
//   play     every line drops in, bottom line first
//   update   only the lines whose text changed fall out and drop back in
//   stop     every line falls out, bottom line first, then the stage hides
//
// Transparent by default, so it keys over video; set a background colour
// for the pen's blue card. No font is fetched: the theme's family is used,
// so the graphic works on the LAN offline.
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

const CSS = `
  .rl { position: absolute; inset: 0; background: var(--rl-bg, transparent); }
  .rl-frame { align-items: center; justify-content: center; }
  .rl-block {
    display: flex; flex-direction: column; align-items: flex-start;
    max-width: 100%; margin: 0;
  }
  .rl-center .rl-block { align-items: center; }
  .rl-line {
    overflow: hidden;                 /* the mask a line drops through */
    padding: .05em .06em .12em;
    margin: -.05em -.06em -.12em;
  }
  .rl-text {
    display: block; margin: 0;
    font-size: var(--rl-size, 7vw);
    line-height: var(--rl-leading, 1.12);
    font-weight: 900; letter-spacing: .01em;
    color: var(--rl-color, #fff);
    white-space: pre-wrap; overflow-wrap: anywhere;
    transform: none; opacity: 1;
    transition:
      transform var(--rl-time, 700ms) var(--bc-ease) var(--rl-delay, 0ms),
      opacity calc(var(--rl-time, 700ms) * .7) linear var(--rl-delay, 0ms);
    will-change: transform, opacity;
  }
  .rl-line.rl-accent .rl-text { color: var(--rl-accent, #ffe221); }
  .rl-text.rl-above { transform: translateY(-115%); opacity: 0; }
  .rl-text.rl-below { transform: translateY(115%); opacity: 0; }
  .rl-text.rl-below {
    transition-duration: var(--rl-out, 420ms), calc(var(--rl-out, 420ms) * .8);
  }
  .rl-no-anim .rl-text { transition: none !important; }
  .rl-center .rl-text { text-align: center; }
  .rl-upper .rl-text { text-transform: uppercase; }
`;

const HTML = `
  <div class="rl">
    <div class="bc-frame rl-frame">
      <div class="rl-block bc-font"></div>
    </div>
  </div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    super('stacked_text', CSS, HTML);
    this.inMs = 700;
    this.outMs = 420;
    this.__time = 700;
    this.__outTime = 420;
    this.__stagger = 110;
    this.__target = [];   // latest requested lines
    this.__lines = [];    // [{ line, span }] currently in the DOM
    this.__built = false;
    this.__exiting = false;
    this.__gen = 0;       // bumps on every new motion; stale timers bail
  }

  // One line per row, trimmed and compacted. The code fallback keeps a
  // raw play (no data, no schema defaults) showing the default text.
  parseText() {
    return String(this.get('text', 'Hi, nice\nto see\nyou here'))
      .replace(/\r\n?/g, '\n')
      .split('\n').map((s) => s.trim()).filter(Boolean);
  }

  render() {
    const root = this.q('.rl');
    if (!root) return;
    const style = root.style;
    style.setProperty('--rl-bg', this.str('backgroundColor', '') || 'transparent');
    style.setProperty('--rl-color', this.str('textColor', '#ffffff'));
    style.setProperty('--rl-accent', this.str('accentColor', '#ffe221'));
    style.setProperty('--rl-size', this.num('fontSize', 7, 2, 20) + 'vw');
    style.setProperty('--rl-leading', String(this.num('lineHeight', 1.12, 0.8, 3)));
    this.__time = Math.round(this.num('dropTime', 700, 200, 3000));
    this.__outTime = Math.max(120, Math.round(this.__time * 0.6));
    this.__stagger = Math.round(this.num('stagger', 110, 0, 500));
    style.setProperty('--rl-time', this.__time + 'ms');
    style.setProperty('--rl-out', this.__outTime + 'ms');
    root.classList.toggle('rl-upper', this.flag('uppercase', true));
    root.classList.toggle('rl-center', this.str('align', 'left') === 'center');
    this.safeArea();

    const texts = this.parseText();
    if (!this.__built || texts.length !== this.__target.length || texts.some((t, i) => t !== this.__target[i])) {
      this.__target = texts;
      this.__textChanged();
    }
    this.__decorate();
    // The moment window covers the whole staggered entrance / exit.
    this.inMs = this.__time + Math.max(0, this.__target.length - 1) * this.__stagger;
    this.outMs = this.__outTime + Math.max(0, this.__target.length - 1) * this.__stagger;
  }

  // Accent on the last line (the pen's yellow third line).
  __decorate() {
    const accent = this.flag('highlightLast', true);
    const last = this.__lines.length - 1;
    this.__lines.forEach(({ line }, i) => line.classList.toggle('rl-accent', accent && i === last));
  }

  __textChanged() {
    // The exit is already playing: the newest text lands when it finishes.
    if (this.__exiting) return;
    if (!this.__playing) {
      this.__build(this.__target);
      this.__decorate();
      this.__settle();
      return;
    }
    if (!this.__built || this.__lines.length !== this.__target.length) {
      this.__replaceAll();
      return;
    }
    this.__replaceChanged();
  }

  // ---- DOM ----------------------------------------------------------

  __build(texts) {
    const block = this.q('.rl-block');
    if (!block) return;
    block.textContent = '';
    this.__lines = texts.map((text) => {
      const line = document.createElement('div');
      line.className = 'rl-line';
      const span = document.createElement('span');
      span.className = 'rl-text';
      span.textContent = text;
      line.appendChild(span);
      block.appendChild(line);
      return { line, span };
    });
    this.__built = true;
  }

  // Put every line in the settled state, without transitions.
  __settle() {
    const root = this.q('.rl');
    if (!root) return;
    root.classList.add('rl-no-anim');
    this.__lines.forEach(({ span }) => {
      span.classList.remove('rl-above', 'rl-below');
      span.style.setProperty('--rl-delay', '0ms');
    });
    void this.stage.offsetWidth;
    root.classList.remove('rl-no-anim');
  }

  // Make the DOM show __target (used at play after an interrupted update).
  __ensure() {
    const same = this.__built && this.__lines.length === this.__target.length
      && this.__lines.every(({ span }, i) => span.textContent === this.__target[i]);
    if (!same) this.__build(this.__target);
  }

  // ---- motion -------------------------------------------------------

  __enter(delay, skip) {
    this.__gen += 1;
    this.__exiting = false;
    this.__ensure();
    this.__decorate();
    const root = this.q('.rl');
    const n = this.__lines.length;
    this.stage.classList.remove('ograf-out');
    // Appear on the command's moment, not when it arrived (like the pack's
    // other broadcast graphics).
    this.stage.style.transition = skip ? 'none' : `opacity 1ms linear ${Math.max(0, Math.round(delay))}ms`;
    this.stage.style.opacity = '1';
    if (!root) return;
    root.classList.add('rl-no-anim');
    this.__lines.forEach(({ span }) => {
      span.classList.remove('rl-below');
      span.classList.add('rl-above');
      span.style.setProperty('--rl-delay', '0ms');
    });
    void this.stage.offsetWidth;
    if (skip) {
      this.__lines.forEach(({ span }) => span.classList.remove('rl-above'));
      void this.stage.offsetWidth;
      root.classList.remove('rl-no-anim');
      return;
    }
    root.classList.remove('rl-no-anim');
    void this.stage.offsetWidth;
    this.__lines.forEach(({ span }, i) => {
      span.style.setProperty('--rl-delay', (delay + (n - 1 - i) * this.__stagger) + 'ms');
      span.classList.remove('rl-above');
    });
  }

  __leave(delay, skip, done) {
    this.__exiting = true;
    const n = this.__lines.length;
    if (skip || !n) {
      done();
      return;
    }
    const root = this.q('.rl');
    root.classList.remove('rl-no-anim');
    this.__lines.forEach(({ span }, i) => {
      span.classList.remove('rl-above');
      span.style.setProperty('--rl-delay', (delay + (n - 1 - i) * this.__stagger) + 'ms');
      span.classList.add('rl-below');
    });
    this.after(Math.max(0, delay + this.__outTime + (n - 1) * this.__stagger) + 30, done);
  }

  __hide() {
    this.__exiting = false;
    this.stage.classList.add('ograf-out');
    this.stage.style.transition = 'none';
    this.stage.style.opacity = '0';
  }

  // Same line count: only the lines whose text changed drop out and back in.
  __replaceChanged() {
    const gen = ++this.__gen;
    const changed = [];
    this.__target.forEach((text, i) => {
      if (this.__lines[i].span.textContent !== text) changed.push(i);
    });
    if (!changed.length) return;
    const order = changed.slice().reverse();   // bottom line leads
    const root = this.q('.rl');
    root.classList.remove('rl-no-anim');
    order.forEach((i, k) => {
      const { span } = this.__lines[i];
      span.classList.remove('rl-above');
      span.style.setProperty('--rl-delay', (k * this.__stagger) + 'ms');
      span.classList.add('rl-below');
    });
    const outTotal = this.__outTime + Math.max(0, order.length - 1) * this.__stagger;
    this.after(outTotal + 30, () => {
      if (gen !== this.__gen || !this.__playing) return;
      root.classList.add('rl-no-anim');
      order.forEach((i) => {
        const { span } = this.__lines[i];
        span.textContent = this.__target[i];
        span.classList.remove('rl-below');
        span.classList.add('rl-above');
        span.style.setProperty('--rl-delay', '0ms');
      });
      void this.stage.offsetWidth;
      root.classList.remove('rl-no-anim');
      void this.stage.offsetWidth;
      order.forEach((i, k) => {
        const { span } = this.__lines[i];
        span.style.setProperty('--rl-delay', ((order.length - 1 - k) * this.__stagger) + 'ms');
        span.classList.remove('rl-above');
      });
    });
  }

  // New line count: the whole stack leaves, then the new one drops in.
  __replaceAll() {
    const gen = ++this.__gen;
    const n = this.__lines.length;
    const rebuild = () => {
      if (gen !== this.__gen || !this.__playing) return;
      this.__build(this.__target);
      this.__decorate();
      this.__enter(0, false);
    };
    if (!n) {
      rebuild();
      return;
    }
    const root = this.q('.rl');
    root.classList.remove('rl-no-anim');
    this.__lines.forEach(({ span }, i) => {
      span.classList.remove('rl-above');
      span.style.setProperty('--rl-delay', ((n - 1 - i) * this.__stagger) + 'ms');
      span.classList.add('rl-below');
    });
    const outTotal = this.__outTime + Math.max(0, n - 1) * this.__stagger;
    this.after(outTotal + 30, rebuild);
  }

  // ---- OGraf lifecycle ---------------------------------------------

  async playAction(params) {
    const p = params || {};
    const skip = !!p.skipAnimation;
    if (!this.__playing) {
      this.__playing = true;
      this.__startAt = this.momentOf(p);
      this.syncClock(p);
    }
    // A second take on the same source replays the drop, like the pen.
    const delay = skip ? 0 : this.momentDelay(p, this.inMs);
    this.__enter(delay, skip);
    return { statusCode: 200 };
  }

  async stopAction(params) {
    const p = params || {};
    const skip = !!p.skipAnimation;
    this.__playing = false;
    this.stopTimer();
    const gen = ++this.__gen;
    const delay = skip ? 0 : this.momentDelay(p, this.outMs);
    this.__leave(delay, skip, () => {
      if (gen !== this.__gen) return;
      this.__hide();
      // Text that arrived during the exit is shown on the next take.
      if (!this.__playing) {
        this.__ensure();
        this.__decorate();
        this.__settle();
      }
      this.onLeft();
    });
    return { statusCode: 200 };
  }
}

export default Graphic;
