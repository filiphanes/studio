// ===============================================================
// big_time_countup.mjs — count-up face (big)
//
// A thin subclass of the shared clock engine (_clock.mjs): the mode is
// fixed to countup; the engine owns the face, formatting and repaint
// interval on the big shared timer face.
// ===============================================================
import ClockGraphic from '../_clock.mjs';

class Graphic extends ClockGraphic {
  constructor() {
    super('big_time_countup', { mode: 'countup', skin: 'big' });
  }
}

export default Graphic;
