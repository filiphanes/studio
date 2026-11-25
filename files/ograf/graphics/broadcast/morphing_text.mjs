// ===============================================================
// morphing_text.mjs — MORPHING TEXT (broadcast pack)
//
// The "Dark Text Animation" (https://codepen.io/alvarotrigo/pen/eYEqPZa)
// as an OGraf graphic, with every look and timing value a data field.
// Two identical text layers share one grid cell: the incoming layer fades
// in while the outgoing one fades out. A small static blur plus the SVG
// threshold filter makes the glyphs melt into each other — the threshold
// turns the opacity ramp into a shape that grows and shrinks, so only
// opacity changes per frame. Blur and text nodes stay cached, so a still
// graphic costs nothing and a morph holds frame rate at stage resolution.
//
// The graphic does NOT cycle through lines. It shows one multi-line text
// and morphs exactly once when that text is updated by an updateAction
// (a cue, a source-link from lyrics/Bible, or a write to the field's bus
// address). Without a new text there is no animation at all.
//
// An empty background colour means transparent, so the graphic keys over
// video; set it to white (and the text colour to black) for the pen's
// original dark-on-light look. No font is fetched: the theme's font
// family is used, so this works with the LAN offline.
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

// Shadow roots keep CSS ids local, but a unique filter id also makes the
// url(#…) reference unambiguous in every engine and with several instances.
let nextId = 0;

const CSS = (filter) => `
  .mtx { position: absolute; inset: 0; background: var(--mtx-bg, transparent); }
  .mtx-frame { align-items: center; justify-content: center; }
  .mtx-svg { position: absolute; width: 0; height: 0; overflow: hidden; }
  .mtx-stack {
    display: grid; grid-template-areas: 'overlap'; place-items: center;
    width: max-content; max-width: 100%; padding: .6vw; box-sizing: border-box;
    filter: url(#${filter});
  }
  .mtx-text {
    grid-area: overlap; margin: 0; max-width: 100%;
    font-family: var(--ograf-font-family, Arial), 'Helvetica Neue', Helvetica, Arial, sans-serif;
    font-size: var(--mtx-size, 8vw); font-weight: 900;
    line-height: var(--mtx-leading, 1.1); letter-spacing: .005em;
    text-align: center; white-space: pre-line; overflow-wrap: anywhere;
    color: var(--mtx-color, #fff); user-select: none;
    filter: blur(3px); /* static: the SVG threshold sharpens it back to crisp edges */
  }
  .mtx-b { opacity: 0; }
  .mtx-upper .mtx-text { text-transform: uppercase; }
`;

const HTML = (filter) => `
  <svg class="mtx-svg" aria-hidden="true" focusable="false">
    <defs>
      <filter id="${filter}" x="-10%" y="-10%" width="120%" height="120%" color-interpolation-filters="sRGB">
        <feGaussianBlur in="SourceGraphic" stdDeviation=".6" result="soft" />
        <feColorMatrix in="soft" type="matrix"
          values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 255 -140" />
      </filter>
    </defs>
  </svg>
  <div class="mtx">
    <div class="bc-frame mtx-frame">
      <div class="mtx-stack">
        <div class="mtx-text mtx-a"></div>
        <div class="mtx-text mtx-b"></div>
      </div>
    </div>
  </div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    const filter = `mtx-threshold-${++nextId}`;
    super('morphing_text', CSS(filter), HTML(filter));
    this.inMs = 400;
    this.outMs = 400;
    this.fadeMs = 200;
    this.__a = this.q('.mtx-a');
    this.__b = this.q('.mtx-b');
    this.__current = '';   // text currently settled on screen
    this.__incoming = '';  // target of an in-flight morph
    this.__target = null;  // last text value seen in the data (null = nothing yet)
    this.__start = 0;
    this.__morphTime = 1;
    this.__morphing = false;
  }

  // One text, many lines. `texts` is accepted as a legacy alias so a cue
  // saved while this graphic was still a looping sequence keeps working.
  parseText() {
    const raw = this.get('text', this.get('texts', ''));
    return String(raw == null ? '' : raw)
      .replace(/\r\n?/g, '\n')
      .split('\n').map((s) => s.trim()).filter(Boolean).join('\n');
  }

  // Cached writes: a frame that has not visibly changed touches no DOM.
  __text(el, text) {
    if (el.__text !== text) {
      el.textContent = text;
      el.__text = text;
    }
  }

  __opacity(el, opacity) {
    const o = Math.round(opacity * 1000) / 10;
    if (el.__opacity !== o) {
      el.style.opacity = o + '%';
      el.__opacity = o;
    }
  }

  // Settled state: the current text crisp, the other layer empty.
  still() {
    this.__text(this.__a, this.__current);
    this.__text(this.__b, '');
    this.__opacity(this.__a, 1);
    this.__opacity(this.__b, 0);
  }

  setMorph(fraction) {
    this.__opacity(this.__a, Math.pow(1 - fraction, 0.4));
    this.__opacity(this.__b, Math.pow(fraction, 0.4));
  }

  // Land on a value when playback ends, so the next take shows it at once.
  finish() {
    this.stopFrames();
    if (this.__morphing) {
      this.__current = this.__incoming;
      this.__morphing = false;
    }
  }

  morphTo(text) {
    this.finish();
    if (text === this.__current) return;
    this.__incoming = text;
    this.__text(this.__a, this.__current);
    this.__text(this.__b, text);
    this.__opacity(this.__a, 1);
    this.__opacity(this.__b, 0);
    if (!this.__current || !this.__playing) {
      // Nothing on screen yet (or a preview update while off air): no morph.
      this.__current = text;
      this.still();
      return;
    }
    this.__morphing = true;
    this.__start = this.clock();
    this.frames((now) => {
      const f = Math.min(1, Math.max(0, (now - this.__start) / (this.__morphTime * 1000)));
      this.setMorph(f);
      if (f < 1) return false;
      this.__current = text;
      this.__morphing = false;
      this.still();
      return true; // one morph, then idle — no loop
    });
  }

  onEnter() {
    this.finish();
    this.still();
  }

  onLeft() {
    this.finish();
    this.still();
    super.onLeft();
  }

  render() {
    const root = this.q('.mtx');
    if (!root) return;
    this.safeArea();
    const style = root.style;
    style.setProperty('--mtx-bg', this.str('backgroundColor', '') || 'transparent');
    style.setProperty('--mtx-color', this.str('textColor', '#ffffff'));
    style.setProperty('--mtx-size', this.num('fontSize', 8, 2, 20) + 'vw');
    style.setProperty('--mtx-leading', String(this.num('lineHeight', 1.1, 0.8, 3)));
    root.classList.toggle('mtx-upper', this.flag('uppercase', false));
    this.__morphTime = this.num('morphTime', 1, 0.1, 10);
    const text = this.parseText();
    if (text === this.__target) return; // a colour/timing edit is not a text update
    this.__target = text;
    this.morphTo(text);
  }
}

export default Graphic;
