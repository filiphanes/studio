/**
 * Operator actions the Rundown backend registers in KV actions.rundown.<id> (ctx.actions.register).
 * The backend listens on actions.rundown.<id> and executes them, so GO works with no panel open.
 * Titles and descriptions are the locale keys actions.rundown.<id>[.description].
 */
export const actions = [
  { id: 'go', keys: ['space', 'g'] },
  { id: 'back' },
  { id: 'reset' },
  // Context action: the panels run it with the cue id they carry.
  { id: 'jump' },
];
