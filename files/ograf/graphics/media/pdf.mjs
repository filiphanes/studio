// ===============================================================
// pdf.mjs — OGraf graphic (TASK 77-generated skeleton)
//
// PDF (bucket B) — one page of a PDF filling the frame. The browser's PDF
// viewer opens `currentPage` through the URL's #page fragment, and a
// small counter shows "current / total" while `numberOfPages` is set.
// The iframe, the overlay and dispose hygiene live in the shared surface
// engine (_surface.mjs).
// ===============================================================
import SurfaceGraphic from '../_surface.mjs';

class Graphic extends SurfaceGraphic {
  // === PORT: pdf render body (hand-authored by TASK 81) ===
  constructor() {
    super('pdf', { mode: 'pdf', hint: 'PDF — set a URL' });
  }
  // === END PORT ===================================================
}

export default Graphic;
