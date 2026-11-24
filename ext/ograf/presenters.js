/**
 * Presenter descriptors for the OGraf source-link menu (lyrics and Bible here; media channels are
 * added from `config.media.channels`). Each descriptor names the presenter's live key and its
 * linkable values; how those values and the on-air state are derived from the live record lives with
 * the presenters themselves in `public/presenter-views.js`, which the backend applies.
 */
export const PRESENTERS = [
  {
    id: 'lyrics',
    values: ['text', 'title', 'section'], // the keys of PRESENTER_VIEWS.lyrics.fields()
    liveKey: 'lyrics.live',
    aliases: { text: ['text', 'line_one', 'body', 'message'], title: ['title', 'line_two'], section: ['section', 'label'] },
  },
  {
    id: 'bible',
    values: ['text', 'ref', 'translation', 'text2', 'ref2'], // the keys of PRESENTER_VIEWS.bible.fields()
    liveKey: 'bible.live',
    aliases: { text: ['text', 'line_one', 'body', 'message'], ref: ['reference', 'ref'], translation: ['translation'], text2: ['text2', 'line_two'], ref2: ['reference2', 'ref2'] },
  },
];
