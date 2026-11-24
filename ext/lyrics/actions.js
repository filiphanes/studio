/**
 * Operator actions the Lyrics backend registers in KV actions.lyrics.<id> (ctx.actions.register).
 * The backend listens on actions.lyrics.<id> and executes them, so they work with no panel open.
 * Titles and descriptions are the locale keys actions.lyrics.<id>[.description].
 * Panel-only conveniences (section labels, focus the song search) are defined by the Verses panel.
 */
export const actions = [
  { id: 'blank', keys: ['h'] },
  { id: 'next', keys: ['arrowright', 'arrowdown', 'pagedown', 'space'], scope: 'panel' },
  { id: 'prev', keys: ['arrowleft', 'arrowup', 'pageup'], scope: 'panel' },
  { id: 'clear', keys: ['escape'], scope: 'panel' },
  // Context actions: the panels run them with the verse index / song path they carry.
  { id: 'go' },
  { id: 'load' },
];
