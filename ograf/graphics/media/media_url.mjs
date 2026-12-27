// ===============================================================
// media_url.mjs — MEDIA
//
// One operator cue for an image, a video or a sound: a file of the
// media folder or a direct address. The shared media engine
// (_media.mjs) does the work; this module only turns on its auto type.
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
