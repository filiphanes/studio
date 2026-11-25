// ===============================================================
// slideshow.mjs — timed picture slideshow
//
// A thin subclass of the shared deck engine (_deck.mjs): each item in
// the Images list is a full-bleed slide. The engine owns the .6 s
// cross-fade, the 1/N indicator, NEXT stepping and the timed advance
// (Loop / Time per Section).
// ===============================================================
import DeckGraphic from '../_deck.mjs';

class Graphic extends DeckGraphic {
  constructor() {
    super('slideshow', { frameClass: 'ograf-slide', fade: true, indicator: true });
    this.emptyText = 'No slides';
  }

  buildFrame(item) {
    const frame = document.createElement('div');
    const img = document.createElement('img');
    img.src = this.url(item);
    frame.appendChild(img);
    return frame;
  }
}

export default Graphic;
