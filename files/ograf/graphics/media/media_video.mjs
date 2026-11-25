// ===============================================================
// media_video.mjs — MEDIA VIDEO
//
// Operator media cue: a video clip from an ordinary filebrowser field,
// full frame. Fields: file (also accepts a `url` value), loop, volume
// (0-100). GO plays, STOP pauses; auto-out gives it a duration.
// The media engine is _media.mjs — this module is just its
// configuration.
// ===============================================================
import MediaGraphic from '../_media.mjs';

class Graphic extends MediaGraphic {
  constructor() {
    super('media-video', { kind: 'video', box: 'frame' });
  }
}

export default Graphic;
