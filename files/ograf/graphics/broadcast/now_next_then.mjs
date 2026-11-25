// ===============================================================
// now_next_then.mjs — Now / Next / Then agenda card
//
// A thin subclass of the shared deck engine (_deck.mjs): one card whose
// three lines are re-filled from the current JSON item. The engine owns
// the timed advance (Loop / Time per Section) and NEXT stepping.
// ===============================================================
import DeckGraphic from '../_deck.mjs';

const NN_CSS = `
  .nn {
    display: flex; flex-direction: column; align-items: center; text-align: center;
    gap: .5vw; min-width: 30vw;
  }
  .nn-sec {
    font-size: var(--ograf-h3-size, .875vw); color: var(--ograf-h2-color, #ccc);
    text-transform: uppercase; letter-spacing: .15em;
  }
  .nn-desc { font-size: var(--ograf-h3-size, .875vw); color: var(--ograf-h2-color, #ccc); }
`;

class Graphic extends DeckGraphic {
  constructor() {
    super('now_next_then', { frameClass: 'nn', singleFrame: true });
    this.stage.insertAdjacentHTML('beforeend', `<style>${NN_CSS}</style>`);
  }

  buildFrame() {
    const frame = document.createElement('div');
    frame.classList.add('ograf-card');
    frame.innerHTML = '<div class="nn-sec"></div><div class="nn-title ograf-h1"></div><div class="nn-desc ograf-aligned"></div>';
    return frame;
  }

  fillFrame(frame, item) {
    const it = item && typeof item === 'object' ? item : {};
    const sec = frame.querySelector('.nn-sec');
    const title = frame.querySelector('.nn-title');
    const desc = frame.querySelector('.nn-desc');
    if (sec) sec.textContent = it.sectionTitle || '';
    if (title) title.textContent = it.title || '';
    if (desc) desc.textContent = it.description || '';
  }
}

export default Graphic;
