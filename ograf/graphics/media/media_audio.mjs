// ===============================================================
// media_audio.mjs — MEDIA AUDIO
//
// Operator audio cue: a hidden media element driven by an ordinary
// filebrowser field, with no visible output. Fields: file (also accepts
// a `url` value), loop, volume (0-100). GO plays, STOP pauses;
// auto-out gives it a duration. The media engine is _media.mjs — this
// module is just its configuration.
// ===============================================================
import MediaGraphic from '../_media.mjs';

class Graphic extends MediaGraphic {
  constructor() {
    super('media-audio', { kind: 'audio', box: 'frame' });
  }
}

export default Graphic;
