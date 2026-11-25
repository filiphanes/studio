// ===============================================================
// image.mjs — IMAGE
//
// A URL still in the theme's card, positioned by the item's Position
// field. Fields: url (also accepts a `file` value), fit (contain |
// cover | fill), position. GO shows it (with the runtime transition),
// STOP hides it; an empty source paints nothing. The media engine is
// _media.mjs — this module is just its configuration.
// ===============================================================
import MediaGraphic from '../_media.mjs';

class Graphic extends MediaGraphic {
  constructor() {
    super('image', { kind: 'image', box: 'inline', fit: 'contain' });
  }
}

export default Graphic;
