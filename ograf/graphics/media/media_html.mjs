// ===============================================================
// media_html.mjs — MEDIA HTML (TASK 169)
//
// A WEB PAGE cue: a page by URL, or a snippet of html, filling the frame.
// The cue kind `html` (manifest v_procue.kind) is portable: CasparCG's HTML
// producer opens the URL itself, OBS re-points a prepared Browser source,
// the web renderer shows it in an iframe.
// Fields: url (a page), html (inline markup — used when there is no url;
// it runs in a sandboxed frame: scripts yes, the ProCue page no).
// The iframe, the empty-state message and dispose hygiene live in the
// shared surface engine (_surface.mjs).
// ===============================================================
import SurfaceGraphic from '../_surface.mjs';

class Graphic extends SurfaceGraphic {
  constructor() {
    super('media-html', { mode: 'html', hint: 'MEDIA HTML — a page URL or some HTML' });
  }
}

export default Graphic;
