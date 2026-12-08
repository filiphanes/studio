/**
 * The standard types: families, channel types and fixture types most rigs start from. `mergeLibrary(show)` adds
 * the ones the show lacks, matched by name (case-insensitive), so it can run on any show and again later: a type the
 * operator already has (or renamed back) is kept as it is, a new one takes the next free id, and references
 * (a channel type's family, a fixture type's channels) point at whichever record carries the name. Pure: it returns
 * the KV writes; the caller puts them. Node and browser.
 */
import { list } from './model.js';

const fam = (name, blend, reactGm) => ({ name, blend, reactGm });
const ct = (name, family, { blend = 'ltp', reactGm = false, defaultValue = 0 } = {}) => ({ name, family, blend, reactGm, defaultValue });

/** Families, by name. Intensity is HTP; LED emitters follow the grand master (dimmerless fixtures dim with it). */
export const FAMILIES = [fam('Dimmer', 'htp', true), fam('Color', 'ltp', true), fam('Position', 'ltp', false), fam('Beam', 'ltp', false), fam('Control', 'ltp', false)];

/** Channel types: `family` names a family above. */
export const CHANNEL_TYPES = [
  ct('Intensity', 'Dimmer', { blend: 'htp', reactGm: true }),
  ...['Red', 'Green', 'Blue', 'White', 'Amber', 'UV', 'Lime', 'Cold white', 'Warm white'].map((n) => ct(n, 'Color', { reactGm: true })),
  ...['Cyan', 'Magenta', 'Yellow', 'CTO', 'Color wheel'].map((n) => ct(n, 'Color')),
  ct('Pan', 'Position', { defaultValue: 0.5 }),
  ct('Tilt', 'Position', { defaultValue: 0.5 }),
  ...['Strobe', 'Gobo', 'Gobo rotation', 'Prism', 'Focus', 'Zoom', 'Iris', 'Frost'].map((n) => ct(n, 'Beam')),
  ...['Speed', 'Control', 'Fog', 'Fan'].map((n) => ct(n, 'Control')),
];

/** Fixture types: each channel `[channel type name, dmxChannel, '16bit'?]` (a 16-bit channel also takes the next one). */
const ft = (name, channels) => ({ name, channels });
export const FIXTURE_TYPES = [
  ft('Dimmer', [['Intensity', 1]]),
  ft('RGB', [['Red', 1], ['Green', 2], ['Blue', 3]]),
  ft('RGBW', [['Red', 1], ['Green', 2], ['Blue', 3], ['White', 4]]),
  ft('RGBWA+UV', [['Red', 1], ['Green', 2], ['Blue', 3], ['White', 4], ['Amber', 5], ['UV', 6]]),
  ft('Par RGBW 6ch', [['Intensity', 1], ['Red', 2], ['Green', 3], ['Blue', 4], ['White', 5], ['Strobe', 6]]),
  ft('Bicolor CW/WW', [['Cold white', 1], ['Warm white', 2]]),
  ft('Strobe', [['Intensity', 1], ['Strobe', 2]]),
  ft('Moving head spot', [['Pan', 1, '16bit'], ['Tilt', 3, '16bit'], ['Speed', 5], ['Intensity', 6], ['Strobe', 7], ['Color wheel', 8], ['Gobo', 9], ['Gobo rotation', 10], ['Prism', 11], ['Focus', 12]]),
  ft('Moving head wash', [['Pan', 1, '16bit'], ['Tilt', 3, '16bit'], ['Speed', 5], ['Intensity', 6], ['Strobe', 7], ['Red', 8], ['Green', 9], ['Blue', 10], ['White', 11], ['Zoom', 12]]),
  ft('Hazer', [['Fog', 1], ['Fan', 2]]),
];

const norm = (s) => String(s ?? '').trim().toLowerCase();

/** The KV writes `[{ key, value }]` that add the missing standard types to `show` (a model from ./model.js). */
export function mergeLibrary(show) {
  const writes = [];
  const add = (kind, items, build) => {
    const byName = new Map(list(show, kind).map((r) => [norm(r.name), r.id]));
    let next = Math.max(0, ...byName.values()) + 1;
    for (const item of items) {
      if (byName.has(norm(item.name))) continue;
      const id = next++;
      byName.set(norm(item.name), id);
      writes.push({ key: `dmx/${kind}/${id}`, value: build(item) });
    }
    return byName;
  };
  const families = add('family', FAMILIES, (f) => ({ ...f }));
  const types = add('channel-type', CHANNEL_TYPES, (c) => ({ ...c, family: families.get(norm(c.family)) }));
  add('fixture-type', FIXTURE_TYPES, (f) => ({
    name: f.name,
    image: '',
    gobos: [],
    channels: f.channels.map(([type, dmxChannel, res = '8bit']) => {
      const def = CHANNEL_TYPES.find((c) => c.name === type);
      return { channelType: types.get(norm(type)), subId: 0, dmxChannel, res, invert: false, defaultValue: def?.defaultValue ?? 0 };
    }),
  }));
  return writes;
}
