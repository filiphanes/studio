// ===============================================================
// webpage.mjs — OGraf graphic (TASK 77-generated skeleton)
//
// Webpage (bucket B) — shows a web page filling the frame. The iframe,
// the empty-state message and dispose hygiene live in the shared surface
// engine (_surface.mjs); this module only names the type and the hint.
// The `url` field (manifest schema) is the page to show.
// ===============================================================
import SurfaceGraphic from '../_surface.mjs';

class Graphic extends SurfaceGraphic {
  // === PORT: webpage render body (hand-authored by TASK 81) ===
  constructor() {
    super('webpage', { mode: 'url', hint: 'Web page — set a URL' });
  }
  // === END PORT ===================================================
}

export default Graphic;
