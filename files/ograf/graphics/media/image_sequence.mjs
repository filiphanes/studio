// ===============================================================
// image_sequence.mjs — fade-free picture deck
//
// A thin subclass of the shared deck engine (_deck.mjs): one picture at
// a time from the Images list (or the single Url fallback), cut without
// a transition and marked with a 1/N indicator. NEXT steps by hand;
// Loop / Time per Section can advance it. Slideshow is the timed deck
// with cross-fades.
// ===============================================================
import DeckGraphic from '../_deck.mjs';

class Graphic extends DeckGraphic {
  constructor() {
    super('image-sequence', { frameClass: 'ograf-fr', indicator: true });
    this.emptyText = 'No frames';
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
