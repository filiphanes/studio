// ===============================================================
// utility_time_of_day.mjs — wall-clock readout (compact)
//
// A thin subclass of the shared clock engine (_clock.mjs): the mode is
// fixed to time_of_day and the engine honours the format, pre and trim
// fields on the shared timer face.
// ===============================================================
import ClockGraphic from '../_clock.mjs';

class Graphic extends ClockGraphic {
  constructor() {
    super('utility_time_of_day', { mode: 'time_of_day', skin: 'compact' });
  }
}

export default Graphic;
