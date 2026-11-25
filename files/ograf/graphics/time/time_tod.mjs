// ===============================================================
// time_tod.mjs — wall-clock time of day (compact)
//
// A thin subclass of the shared clock engine (_clock.mjs): the mode is
// fixed to time_of_day; the engine owns the face, formatting and
// repaint interval on the shared timer face.
// ===============================================================
import ClockGraphic from '../_clock.mjs';

class Graphic extends ClockGraphic {
  constructor() {
    super('time_tod', { mode: 'time_of_day', skin: 'compact' });
  }
}

export default Graphic;
