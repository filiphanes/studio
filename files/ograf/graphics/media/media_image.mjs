// ===============================================================
// media_image.mjs — MEDIA IMAGE
//
// Operator media cue: a full-frame still from an ordinary filebrowser
// field. Fields: file (also accepts a `url` value), fit (contain |
// cover | fill). GO shows it (with the runtime's in transition), STOP
// hides it. The media engine is _media.mjs — this module is just its
// configuration.
// ===============================================================
import MediaGraphic from '../_media.mjs';

class Graphic extends MediaGraphic {
  constructor() {
    super('media-image', { kind: 'image', box: 'frame', fit: 'contain' });
  }
}

export default Graphic;
