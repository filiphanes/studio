/** Who uses a record: the `shell.inUse` modules of the extensions (docs/extensions.md "Undo"). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { usedBy as cues } from '../ext/rundown/in-use.js';
import { usedBy as layers } from '../ext/playout/in-use.js';
import { usedBy as lights } from '../ext/dmx/in-use.js';
import { matchKey } from '../public/keyexpr.js';

const kv = (records) => ({ fetchEntries: async (p) => new Map(Object.entries(records).filter(([k]) => matchKey(p, k)).map(([k, value]) => [k, { value, revision: '1' }])) });
const keys = async (usedBy, key, records) => (await usedBy(key, kv(records))).map((e) => e.key).sort();

test('an input: the layers that have it, not the multiview that shows every input', async () => {
  const cam = { type: 'input', input: 'cam' };
  const records = {
    'channel/playout/main': { name: 'Main' },
    'channel/playout/mv': { multiview: 'auto' },
    'playout/main/layer/1/producer': cam,
    'playout/main/layer/2/next': cam,
    'playout/main/layer/3/live': { producer: cam, visible: true },
    'playout/main/layer/4/producer': { type: 'input', input: 'cam2' },
    'playout/mv/layer/1/producer': cam,
  };
  assert.deepEqual(await keys(layers, 'playout/input/cam', records), ['playout/main/layer/1/producer', 'playout/main/layer/2/next', 'playout/main/layer/3/live']);
  assert.deepEqual(await keys(layers, 'channel/playout/main', records), []);
});

test('the lighting show: who names a fixture, a group, a type, an effect', async () => {
  const records = {
    'dmx/channel-type/1': { family: 2 },
    'dmx/fixture-type/1': { channels: [{ channelType: 1 }] },
    'dmx/fixture/5': { fixtureType: 1 },
    'dmx/group/1': { lines: [{ plus: true, target: 'fixture', from: 1, thru: true, to: 9 }] },
    'dmx/group/2': { lines: [{ plus: true, target: 'group', from: 5, thru: false, to: 9 }] },
    'dmx/cue/1/1.5': { values: [{ fixtureId: 5, channelType: 1, value: 1 }], effects: [{ effect: 3, level: 1 }] },
    'dmx/effect/3': { colors: { areas: [{ fixture: 5 }, { group: 4 }] }, rows: [{ group: 6, channelType: 1 }] },
    'dmx/programmer/5/0/1': 0.5,
  };
  const uses = (key) => keys(lights, key, records);
  assert.deepEqual(await uses('dmx/fixture/5'), ['dmx/cue/1/1.5', 'dmx/effect/3', 'dmx/group/1', 'dmx/programmer/5/0/1']);
  assert.deepEqual(await uses('dmx/fixture/10'), []);
  assert.deepEqual(await uses('dmx/group/5'), ['dmx/group/2']);
  assert.deepEqual([await uses('dmx/group/4'), await uses('dmx/group/6')], [['dmx/effect/3'], ['dmx/effect/3']]);
  assert.deepEqual(await uses('dmx/effect/3'), ['dmx/cue/1/1.5']);
  assert.deepEqual(await uses('dmx/channel-type/1'), ['dmx/cue/1/1.5', 'dmx/effect/3', 'dmx/fixture-type/1', 'dmx/programmer/5/0/1']);
  assert.deepEqual([await uses('dmx/family/2'), await uses('dmx/fixture-type/1')], [['dmx/channel-type/1'], ['dmx/fixture/5']]);
  assert.deepEqual([await uses('dmx/cuelist/1'), await uses('dmx/gm'), await uses('media/x/y')], [[], [], []]);
});

test('a cue: what it writes to, and what its values name', async () => {
  const cue = (key, value) => ({ title: 'x', actions: [{ op: 'set', key, value }] });
  const records = {
    'rundown/list/a/cues/1': cue('playout/main/layer/10/producer', { type: 'input', input: 'cam', transition: { style: 'mix' } }),
    'rundown/list/a/cues/2': cue('dmx/@command/go', { cuelist: 3 }),
    'rundown/list/a/cues/3': cue('dmx/effect/3/level', 1),
    'rundown/list/a/cues/4': cue('media/foyer/media', { url: 'x' }),
    'rundown/list/a/cues/5': cue('media/foyer2/media', { url: 'x', input: 'cam' }),
    'rundown/list/a/cues/6': { title: 'a note' },
  };
  const uses = (key) => keys(cues, key, records);
  const cueKey = (n) => [`rundown/list/a/cues/${n}`];
  assert.deepEqual(await uses('playout/input/cam'), cueKey(1));
  assert.deepEqual(await uses('dmx/cuelist/3'), cueKey(2));
  assert.deepEqual(await uses('dmx/effect/3'), cueKey(3));
  assert.deepEqual(await uses('channel/media/foyer'), cueKey(4));
  assert.deepEqual([await uses('dmx/effect/33'), await uses('dmx/cue/3/1'), await uses('layout/desk')], [[], [], []]);
});
