// ===============================================================
// ticker.mjs — single-line ticker
//
// A thin subclass of the shared deck engine (_deck.mjs): one fixed row
// (title + message) re-filled with the current JSON item on every step.
// No auto-advance: NEXT moves through the items.
// ===============================================================
import DeckGraphic from '../_deck.mjs';

const TICKER_CSS = `
  .ograf-tk { display: flex; align-items: center; gap: 1.5vw; width: 100%; }
  .tk-title { white-space: nowrap; }
  .tk-msg {
    flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; font-size: var(--ograf-h2-size, 1.5vw);
    color: var(--ograf-h2-color, #ccc);
  }
`;

class Graphic extends DeckGraphic {
  constructor() {
    super('ticker', { frameClass: 'ograf-tk', singleFrame: true, autoplay: false });
    this.stage.insertAdjacentHTML('beforeend', `<style>${TICKER_CSS}</style>`);
  }

  buildFrame() {
    const frame = document.createElement('div');
    frame.classList.add('ograf-card');
    frame.innerHTML = '<div class="tk-title ograf-h1"></div><div class="tk-msg ograf-aligned"></div>';
    return frame;
  }

  fillFrame(frame, item) {
    const msg = frame.querySelector('.tk-msg');
    if (!msg) return;
    const it = item && typeof item === 'object' ? item : { body: item };
    msg.textContent = (it.title ? it.title + ' — ' : '') + (it.body || '');
  }

  render(data) {
    super.render(data);
    const title = this.q('.tk-title');
    if (title) title.textContent = this.get('title', '');
  }
}

export default Graphic;
