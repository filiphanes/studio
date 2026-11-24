/**
 * Operator actions the media backend registers in KV actions.media.<id> (ctx.actions.register).
 * The backend listens on actions.media.<id> and executes them for the channel named in the payload
 * ({ channel: "<id>" }, plus the value the matching media.<channel>.cmd.<action> takes), so they
 * work from any station. Titles and descriptions are the locale keys actions.media.<id>[.description].
 */
export const actions = [
  { id: 'playPause', keys: ['k'] },
  { id: 'stop', keys: ['shift+k'] },
  { id: 'restart' },
  // Context actions: the Media panel runs them with its channel and the clicked/changed value.
  { id: 'go' },
  { id: 'seek' },
  { id: 'trim' },
  { id: 'loop' },
  { id: 'volume' },
  { id: 'speed' },
];
