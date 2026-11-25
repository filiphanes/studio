// ===============================================================
// utility_speaker_timer.mjs — speaker countdown (speaker)
//
// A thin subclass of the shared clock engine (_clock.mjs): the mode is
// fixed to countdown; the engine adds the two warning colour bands and
// the baseline speaker row on the shared timer face.
// ===============================================================
import ClockGraphic from '../_clock.mjs';

class Graphic extends ClockGraphic {
  constructor() {
    super('utility_speaker_timer', { mode: 'countdown', skin: 'speaker' });
  }
}

export default Graphic;
