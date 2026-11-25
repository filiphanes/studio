// ===============================================================
// map.mjs — OGraf graphic (TASK 77-generated skeleton)
//
// Map (bucket B) — a Google Maps embed filling the frame: the `query`
// location plus a `zoom` level, or an `url` embed address used as-is.
// The iframe, the empty-state message and dispose hygiene live in the
// shared surface engine (_surface.mjs).
// ===============================================================
import SurfaceGraphic from '../_surface.mjs';

class Graphic extends SurfaceGraphic {
  // === PORT: map render body (hand-authored by TASK 81) ===
  constructor() {
    super('map', { mode: 'map', hint: 'Map — set a location' });
  }
  // === END PORT ===================================================
}

export default Graphic;
