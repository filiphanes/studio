// ===============================================================
// time_countdown.mjs — countdown face (compact)
//
// A thin subclass of the shared clock engine (_clock.mjs): the mode is
// fixed to countdown; the engine owns the face, formatting and repaint
// interval on the shared timer face.
// ===============================================================
import ClockGraphic from '../_clock.mjs';

class Graphic extends ClockGraphic {
  constructor() {
    super('time_countdown', { mode: 'countdown', skin: 'compact' });
  }
}

export default Graphic;
