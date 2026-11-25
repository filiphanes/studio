// ===============================================================
// time.mjs — time / timer readout (compact)
//
// A thin subclass of the shared clock engine (_clock.mjs): the mode
// follows the timerType field and the engine owns the face, formatting
// and repaint interval on the shared timer face.
// ===============================================================
import ClockGraphic from '../_clock.mjs';

class Graphic extends ClockGraphic {
  constructor() {
    super('time', { skin: 'compact' });
  }
}

export default Graphic;
