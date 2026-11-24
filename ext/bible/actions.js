/**
 * Operator actions the Bible backend registers in KV actions.bible.<id> (ctx.actions.register).
 * The backend listens on actions.bible.<id> and executes them; titles and descriptions are the
 * locale keys actions.bible.<id>[.description] in locales/<lang>.json.
 */
export const actions = [
  { id: 'blank', keys: ['b'], scope: 'panel' },
  { id: 'next', keys: ['arrowright', 'arrowdown', 'pagedown', 'space'], scope: 'panel' },
  { id: 'prev', keys: ['arrowleft', 'arrowup', 'pageup'], scope: 'panel' },
  { id: 'clear', keys: ['escape'], scope: 'panel' },
  // Context actions: the panel runs them with the passage / reference / translation it carries.
  { id: 'show' },
  { id: 'ref' },
  { id: 'translation' },
];
