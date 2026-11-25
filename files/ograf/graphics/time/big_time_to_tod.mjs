// ===============================================================
// big_time_to_tod.mjs — countdown to a time of day (big)
//
// A thin subclass of the shared clock engine (_clock.mjs): the mode is
// fixed to to_time_of_day; the engine owns the face, formatting and
// repaint interval on the big shared timer face.
// ===============================================================
import ClockGraphic from '../_clock.mjs';

class Graphic extends ClockGraphic {
  constructor() {
    super('big_time_to_tod', { mode: 'to_time_of_day', skin: 'big' });
  }
}

export default Graphic;
