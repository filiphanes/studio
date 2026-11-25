// ===============================================================
// video.mjs — VIDEO
//
// A video from a URL (or a `file` value) on the web renderer, full
// frame. Fields: url, fit (contain | cover | fill), currentTime. GO
// plays, STOP pauses; position/duration are reported by the player.
// The media engine is _media.mjs — this module is just its
// configuration.
// ===============================================================
import MediaGraphic from '../_media.mjs';

class Graphic extends MediaGraphic {
  constructor() {
    super('video', { kind: 'video', box: 'frame' });
  }
}

export default Graphic;
