/**
 * Link suggestions for the Inspector: the presenters whose live records a source field is usually linked to
 * (lyrics and the Bible here; media channels come from `mediaPresenterSource`). A suggestion only helps write
 * a link string — `<liveKey>#<value>` — so it is not runtime logic: the backend follows any link, also to a
 * key that is not listed here. `values` are paths into the live record; `labels` names the locale key
 * (`value.<label>`) of a value whose path is not its label.
 */
export const PRESENTERS = [
  {
    id: 'lyrics',
    liveKey: 'lyrics.live',
    values: ['text', 'title', 'name'],
    labels: { name: 'section' },
  },
  {
    id: 'bible',
    liveKey: 'bible.live',
    values: ['text', 'ref', 'translation', 'text2', 'ref2'], // text/text2: the verses joined (derived by the Bible backend)
  },
];
