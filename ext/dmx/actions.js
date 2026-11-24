/**
 * Operator actions the DMX backend registers in KV actions.dmx.<id> (ctx.actions.register).
 * The backend listens on actions.dmx.<id> and executes them, so they work with no panel open.
 * Titles are the locale keys actions.dmx.<id> in locales/<lang>.json.
 */
export const actions = [{ id: 'blackout' }, { id: 'blackoutOn' }, { id: 'blackoutOff' }, { id: 'full' }, { id: 'clear' }];
