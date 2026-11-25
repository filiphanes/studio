// ===============================================================
// big_time.mjs — time / timer readout (big)
//
// A thin subclass of the shared clock engine (_clock.mjs): the mode
// follows the timerType field and the engine owns the face, formatting
// and repaint interval on the big shared timer face.
//
// The optional `css` field is raw declarations applied to the clock
// face, e.g. font-family: 'Arial Black', Arial, sans-serif;
// font-size: 16vw; — a no-op when empty (or a comment-only example).
// ===============================================================
import ClockGraphic from '../_clock.mjs';

class Graphic extends ClockGraphic {
  constructor() {
    super('big_time', { skin: 'big' });
  }

  render() {
    const face = this.q('.ograf-time');
    if (face) face.style.cssText = String(this.get('css', '') || '');
  }
}

export default Graphic;
