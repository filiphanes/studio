// ===============================================================
// audio.mjs — AUDIO
//
// URL-based audio cue: plays an audio file on the web renderer with no
// visible chrome. Fields: url (also accepts a `file` value),
// currentTime. GO plays, STOP pauses; position/duration are reported by
// the player. The media engine is _media.mjs — this module is just its
// configuration.
// ===============================================================
import MediaGraphic from '../_media.mjs';

class Graphic extends MediaGraphic {
  constructor() {
    super('audio', { kind: 'audio', box: 'frame' });
  }
}

export default Graphic;
