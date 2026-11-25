// ===============================================================
// utility_sync.mjs — sync clock (compact)
//
// A thin subclass of the shared clock engine (_clock.mjs): the mode is
// fixed to time_of_day, and a valid pushed `time` value (ms epoch)
// drives the face instead of the local clock.
// ===============================================================
import ClockGraphic from '../_clock.mjs';

class Graphic extends ClockGraphic {
  constructor() {
    super('utility_sync', { mode: 'time_of_day', skin: 'compact', sync: true });
  }
}

export default Graphic;
