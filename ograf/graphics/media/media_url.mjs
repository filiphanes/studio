// ===============================================================
// media_url.mjs — MEDIA FROM URL
//
// One operator cue for a direct image, video or audio address. The
// shared media engine (_media.mjs) does the work; this module only
// turns on its auto type, so the same graphic can show a picture,
// play a clip or stream sound without the operator choosing a
// dedicated URL graphic first.
//
// Fields: url, type (auto | image | video | audio), fit, loop,
// volume, currentTime, speed, start, end. Auto reads the
// address's extension; an extensionless address can be forced with
// Type. GO plays / shows, STOP pauses / hides.
// ===============================================================
import MediaGraphic from '../_media.mjs';

class Graphic extends MediaGraphic {
  constructor() {
    super('media-url', { kind: 'auto', box: 'frame', fit: 'contain' });
  }
}

export default Graphic;
