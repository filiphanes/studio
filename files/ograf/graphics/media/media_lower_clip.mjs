// ===============================================================
// media_lower_clip.mjs — MEDIA LOWER CLIP
//
// Operator media cue for over-the-shoulder use: a framed video band
// across the lower screen (object-fit cover, theme-aware border and
// rounding through the shared .ograf-card tokens). Fields: file (also
// accepts a `url` value), width (20-92 % of the screen), height (vh),
// volume (0-100). The media engine is _media.mjs — this module is just
// its configuration.
// ===============================================================
import MediaGraphic from '../_media.mjs';

class Graphic extends MediaGraphic {
  constructor() {
    super('media-lower-clip', { kind: 'video', box: 'lower' });
  }
}

export default Graphic;
