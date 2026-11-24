// ===============================================================
// _deck.mjs — the shared stepped-deck engine
//
// slideshow, image_sequence, ticker and now_next_then are thin
// subclasses of this class. It owns the one thing they share: a list
// of items (pictures, ticker messages, agenda cards) shown one at a
// time, stepped by NEXT (playAction delta/goto) or, for timed decks,
// by a per-item interval from timePerSection.
//
// Two frame shapes:
//   stacked (default)  every item is its own full-bleed frame; `active`
//                      marks the visible one (optional .6 s fade)
//   singleFrame        one box in the graphic's own layout is re-filled
//                      with the current item (ticker, now, next, then)
//
// A subclass supplies its type/options and, when the default image
// frame is not enough, buildFrame(item) — the frame markup — and
// fillFrame(frame, item) — its contents. Re-rendering with the same
// item list never rebuilds the DOM, so an update keeps the current
// item and the running auto-advance.
// ===============================================================
import BaseGraphic from './_runtime.mjs';

const DECK_CSS = `
  .deck { box-sizing: border-box; }
  /* Stacked image deck: full bleed, one frame visible at a time. */
  .deck-stack {
    position: absolute; inset: 0; overflow: hidden; background: #000;
    display: flex; align-items: center; justify-content: center;
  }
  .deck-stack .deck-frame {
    position: absolute; inset: 0; box-sizing: border-box;
    display: flex; align-items: center; justify-content: center;
    opacity: 0; pointer-events: none;
  }
  .deck-stack.deck-fade .deck-frame { transition: opacity .6s ease; }
  .deck-stack .deck-frame.active { opacity: 1; }
  /* Single-frame deck: the frame is the graphic's one box, laid out by
     the stage exactly as if it were the graphic's own markup. */
  .deck-single { display: contents; }
  .deck-single .deck-frame { opacity: 1; }
  .deck-frame img { max-width: 100%; max-height: 100%; object-fit: contain; }
  .deck-idx {
    position: absolute; right: 1vw; bottom: 1vw;
    color: rgba(255,255,255,.7); font: 1vw Arial, sans-serif;
  }
`;

class DeckGraphic extends BaseGraphic {
  constructor(type, opts = {}) {
    super();
    this.type = type;
    this.frameClass = opts.frameClass || '';
    this.itemMode = opts.itemMode === 'custom' ? 'custom' : 'image';
    this.singleFrame = !!opts.singleFrame;
    this.fade = !!opts.fade;
    this.indicator = !!opts.indicator;
    this.autoStep = opts.autoplay !== false;

    // Step state (per instance; the deck is rebuilt only when items change).
    this.items = [];
    this.deck = [];
    this.frames = [];
    this.index = 0;
    this.loop = true;
    this.autoplay = this.autoStep;
    this.tps = 5000;
    this.emptyText = 'No data';

    this.stage.innerHTML = `<style>${DECK_CSS}</style><div class="deck ${this.singleFrame ? 'deck-single' : 'deck-stack'}${this.fade ? ' deck-fade' : ''}"></div>`;
  }

  // BaseGraphic.playAction routes a delta to goTo(this.__index + delta);
  // keep that alias pointing at the deck's public index so NEXT works.
  get __index() { return this.index; }
  set __index(v) { this.index = Number(v) || 0; }

  // ================================================================
  // Data intake
  // ================================================================

  render(data) {
    this.readFields();
    const sig = JSON.stringify(this.deck);
    if (sig !== this.sig) {
      this.sig = sig;
      this.build();
    }
    this.show(this.index);
  }

  // items / url / loop / timePerSection -> deck + timing.
  readFields() {
    const items = this.list(this.get('items'));
    if (!items.length) {
      const single = this.list(this.get('url'));
      if (single.length) items.push(single[0]);
    }
    this.items = items;
    this.deck = items
      .map((item) => this.normalise(item))
      .filter((item) => item !== '' && item !== null && item !== undefined);

    // "looping" wraps and auto-advances; "once" plays through once and
    // stops on the last; "manual" (slideshow) wraps but never advances
    // by itself.
    const loop = this.get('loop', 'looping');
    const text = String(loop);
    const noWrap = loop === false || loop === 0 || text === 'false' || text === 'once';
    const manual = text === 'manual';
    this.loop = !noWrap;
    this.autoplay = this.autoStep && !manual;

    const tps = parseFloat(this.get('timePerSection', 5));
    this.tps = (Number.isFinite(tps) && tps > 0 ? tps : 5) * 1000;
  }

  // Image decks name a file; custom decks keep their objects.
  normalise(item) {
    if (this.itemMode === 'image' && item && typeof item === 'object' && item.url) {
      return this.url(item.url);
    }
    return item;
  }

  // ================================================================
  // Frames
  // ================================================================

  build() {
    const box = this.q('.deck');
    if (!box) return;
    this.frames = [];
    this.indexEl = null;
    box.innerHTML = '';

    // A single-frame graphic keeps its one box even with no items, so a
    // ticker title or an empty agenda card still renders.
    if (this.singleFrame) {
      this.frameFor(this.deck[this.index], 0);
      return;
    }
    if (!this.deck.length) {
      const empty = document.createElement('div');
      empty.className = 'deck-empty ograf-empty';
      empty.textContent = this.emptyText;
      box.appendChild(empty);
      return;
    }
    this.deck.forEach((item, i) => {
      const frame = this.frameFor(item, i);
      if (frame) this.fillFrame(frame, item);
    });
    if (this.indicator) {
      this.indexEl = document.createElement('div');
      this.indexEl.className = 'deck-idx';
      box.appendChild(this.indexEl);
    }
  }

  // Build one frame, give it the engine's classes, append it, remember it.
  frameFor(item, i) {
    const frame = this.buildFrame(item, i);
    if (!frame) return null;
    frame.classList.add('deck-frame');
    if (this.frameClass) frame.classList.add(this.frameClass);
    this.q('.deck').appendChild(frame);
    this.frames.push(frame);
    return frame;
  }

  // Default frame: a plain box, or an image for an image deck.
  buildFrame(item) {
    const frame = document.createElement('div');
    if (this.itemMode === 'image') {
      const src = item && typeof item === 'object' ? item.url : item;
      if (src) {
        const img = document.createElement('img');
        img.src = this.url(src);
        frame.appendChild(img);
      }
    }
    return frame;
  }

  // Hook for decks whose frames carry text (singleFrame or custom).
  fillFrame(/* frame, item */) { /* no-op for image decks */ }

  // ================================================================
  // Stepping
  // ================================================================

  // Wrap when looping, clamp when playing once.
  show(i) {
    const n = this.deck.length;
    if (!n) {
      this.index = 0;
      this.frames.forEach((frame) => frame.classList.remove('active'));
      if (this.singleFrame && this.frames[0]) this.fillFrame(this.frames[0], undefined);
      return 0;
    }
    let idx = Number.isFinite(i) ? Math.trunc(i) : this.index;
    idx = this.loop ? ((idx % n) + n) % n : Math.max(0, Math.min(n - 1, idx));
    this.index = idx;

    if (this.singleFrame) {
      const frame = this.frames[0];
      if (frame) {
        frame.classList.add('active');
        this.fillFrame(frame, this.deck[idx]);
      }
    } else {
      this.frames.forEach((frame, k) => {
        frame.classList.toggle('active', k === idx);
        if (k === idx) this.fillFrame(frame, this.deck[idx]);
      });
    }
    if (this.indexEl) this.indexEl.textContent = (idx + 1) + '/' + n;
    return idx;
  }

  // Absolute step — the runtime routes playAction goto here.
  goTo(i) {
    const n = Number(i);
    if (!Number.isFinite(n)) return this.index;
    return this.show(n);
  }

  // Relative step — NEXT (playAction delta) and auto-advance.
  step(delta) {
    const d = parseInt(delta, 10);
    return this.show(this.index + (Number.isFinite(d) ? d : 1));
  }

  // ================================================================
  // Autoplay
  // ================================================================

  autoAdvance() {
    this.clearTicks();
    this.every(this.tps || 5000, () => this.step(1));
  }

  async playAction(params) {
    const r = await super.playAction(params);
    if (this.autoplay && this.deck.length >= 2) this.autoAdvance();
    return r;
  }

  async updateAction(params) {
    const sig = this.sig;
    const before = this.index;
    await super.updateAction(params);
    if (this.__playing) {
      // A live update keeps the operator's place; a shorter list clamps.
      if (this.deck.length) this.show(Math.min(before, this.deck.length - 1));
      if (this.sig !== sig) {
        if (this.autoplay && this.deck.length >= 2) this.autoAdvance();
        else this.clearTicks();
      }
    }
    return { statusCode: 200 };
  }

  async stopAction() {
    this.clearTicks();
    return super.stopAction();
  }
}

export default DeckGraphic;
