/**
 * The controls of a full-size Behringer X-Touch in Xctl mode, as the names Studio uses for them. Pure data, shared
 * by the backend, the bindings panel and the tests.
 *
 *   fader/1 … fader/8, fader/main       motor faders (0 to 16383)
 *   dial/1 … dial/8, dial/jog           endless encoders and the jog wheel (relative)
 *   button/<name>[/<1-8>]               every button, after the Xctl note number
 *
 * A binding's `control` is one of the ids in CONTROLS. Touch sensors (notes 104 to 112) are published as events but
 * are not bindable controls.
 */

/** Full-scale position of a fader. 0 dB is about 12800 (the X-Touch's own law, not linear in dB). */
export const FADER_MAX = 16383;

const channels = [1, 2, 3, 4, 5, 6, 7, 8];

export const FADERS = [
  ...channels.map((channel, index) => ({ id: `fader/${channel}`, kind: 'fader', channel, index })),
  { id: 'fader/main', kind: 'fader', channel: null, index: 8 },
];

export const DIALS = [
  ...channels.map((channel, index) => ({ id: `dial/${channel}`, kind: 'dial', channel, cc: 16 + index })),
  { id: 'dial/jog', kind: 'dial', channel: null, cc: 60 },
];

/** Note numbers of the buttons: channel strips 0..39, then the Xctl note map from 40 to 101. Pure XCTL. */
const BUTTON_NOTES = [
  ...channels.flatMap((n, i) => [
    [i, `button/rec/${n}`, n],
    [8 + i, `button/solo/${n}`, n],
    [16 + i, `button/mute/${n}`, n],
    [24 + i, `button/select/${n}`, n],
    [32 + i, `button/encoder/${n}`, n],
  ]),
];

const GLOBAL = {
  40: 'track',
  41: 'send',
  42: 'pan',
  43: 'plugin',
  44: 'eq',
  45: 'inst',
  46: 'bank-left',
  47: 'bank-right',
  48: 'channel-left',
  49: 'channel-right',
  50: 'flip',
  51: 'global-view',
  52: 'name-value',
  53: 'beats',
  54: 'f1',
  55: 'f2',
  56: 'f3',
  57: 'f4',
  58: 'f5',
  59: 'f6',
  60: 'f7',
  61: 'f8',
  62: 'midi-tracks',
  63: 'inputs',
  64: 'audio-tracks',
  65: 'audio-inst',
  66: 'aux',
  67: 'buses',
  68: 'outputs',
  69: 'user',
  70: 'shift',
  71: 'option',
  72: 'control',
  73: 'alt',
  74: 'read',
  75: 'write',
  76: 'trim',
  77: 'touch',
  78: 'latch',
  79: 'group',
  80: 'save',
  81: 'undo',
  82: 'cancel',
  83: 'enter',
  84: 'marker',
  85: 'nudge',
  86: 'cycle',
  87: 'drop',
  88: 'replace',
  89: 'click',
  90: 'solo',
  91: 'rewind',
  92: 'fast-forward',
  93: 'stop',
  94: 'play',
  95: 'record',
  96: 'up',
  97: 'down',
  98: 'left',
  99: 'right',
  100: 'zoom',
  101: 'scrub',
};

for (const [note, name] of Object.entries(GLOBAL)) BUTTON_NOTES.push([Number(note), `button/${name}`, null]);

export const BUTTONS = BUTTON_NOTES.map(([note, id, channel]) => ({ id, kind: 'button', channel, note }));

export const CONTROLS = [...FADERS, ...DIALS, ...BUTTONS];

const byId = new Map(CONTROLS.map((control) => [control.id, control]));
const byNote = new Map(BUTTONS.map((control) => [control.note, control]));
const byCc = new Map(DIALS.map((control) => [control.cc, control]));
const byFader = new Map(FADERS.map((control) => [control.index, control]));

/** The control a binding names, or null. */
export const controlOf = (id) => byId.get(id) ?? null;

/** The button at an Xctl note number (102, 103 and the LEDs 113 to 115 have none). */
export const buttonOf = (note) => byNote.get(note) ?? null;

/** The dial or jog wheel at an Xctl controller number. */
export const dialOf = (cc) => byCc.get(cc) ?? null;

/** The fader at a pitch-bend channel (0 to 8; 8 is main). */
export const faderOf = (index) => byFader.get(index) ?? null;

/** The touch sensor at a note (104 to 112), as an event name; null for any other note. */
export function touchOf(note) {
  if (note < 104 || note > 112) return null;
  return note === 112 ? 'touch/main' : `touch/${note - 103}`;
}

export const CONTROL_IDS = CONTROLS.map((control) => control.id);
