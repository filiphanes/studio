/**
 * The tally and the channel live (GSTREAMER.md T27, ext/playout/server/tally.js): pure functions over plain state, no hub.
 *
 *   node --test test/playout-tally.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { diffOutputs, liveKey, tallyKey, tallyOutputs } from '../ext/playout/server/tally.js';

const T = 1764150000000.5; // a hub ms take time
const RUN = { style: 'mix', startedAt: T, duration: 1000, easing: 'linear' };

/** A channel record: the fields the tally reads. */
const chan = (order, tally = true) => ({ name: `Channel ${order}`, order, tally });
/** Producers, as a LayerLive holds them (the types the tally reads). */
const input = (id) => ({ type: 'input', input: id });
const route = (channel, extra = {}) => ({ type: 'route', channel, ...extra });
/**
 * A layer record: `on` and `visibility` as the backend passes them (left out when omitted), and its LayerLive with
 * `producer`, `next` and `transition`.
 */
function layer(producer, { on, visibility, next = null, transition = null } = {}) {
  return { ...(on === undefined ? {} : { on }), ...(visibility === undefined ? {} : { visibility }), live: { producer, next, transition } };
}
/** The outputs of a state, read by channel and input. */
function run(channels, layers) {
  const { outputs, errors } = tallyOutputs({ channels, layers });
  return { outputs, errors, live: (c) => outputs.get(liveKey(c)), tally: (i) => outputs.get(tallyKey(i)) };
}

test('direct: an input on a shown layer is on air and on program of its tally channel', () => {
  const r = run({ main: chan(0) }, { main: { 10: layer(input('cam1')) } });
  assert.deepEqual(r.live('main'), { layers: [10], onAir: ['cam1'], next: [] });
  assert.deepEqual(r.tally('cam1'), { program: ['main'], preview: [] });
  assert.deepEqual([...r.outputs.keys()], ['playout.main.live', 'playout.input.cam1.tally']);
  assert.deepEqual(r.errors, []);
});

test('routed: a route producer shows the on-air inputs of the layer it names, on both channels', () => {
  const r = run({ main: chan(0), aux: chan(1) }, { main: { 10: layer(route('aux', { layer: 1 })) }, aux: { 1: layer(input('cam1')) } });
  assert.deepEqual(r.live('main'), { layers: [10], onAir: ['cam1'], next: [] });
  assert.deepEqual(r.live('aux'), { layers: [1], onAir: ['cam1'], next: [] });
  assert.deepEqual(r.tally('cam1'), { program: ['main', 'aux'], preview: [] });
});

test('nested route: routes resolve through routes, and a tally: false channel passes its inputs on', () => {
  const r = run(
    { main: chan(0), aux: chan(1), pip: chan(2, false) },
    {
      main: { 10: layer(route('pip')) }, // the whole of pip
      pip: { 1: layer(route('aux', { layer: 2 })) },
      aux: { 2: layer(input('cam2')) },
    },
  );
  assert.deepEqual(r.live('pip'), { layers: [1], onAir: ['cam2'], next: [] });
  assert.deepEqual(r.live('main'), { layers: [10], onAir: ['cam2'], next: [] });
  assert.deepEqual(r.tally('cam2'), { program: ['main', 'aux'], preview: [] }, 'pip feeds no tally');
});

test('cycle: a route that closes a loop is cut and reported as an error value; the rest still resolves', () => {
  const r = run(
    { main: chan(0), aux: chan(1) },
    {
      main: { 10: layer(route('aux')) }, // the whole of aux
      aux: { 1: layer(route('main', { layer: 10 })), 2: layer(input('cam2')) },
    },
  );
  assert.deepEqual(r.live('main'), { layers: [10], onAir: ['cam2'], next: [] }, 'main/10 to aux/2 is outside the loop');
  assert.deepEqual(r.live('aux'), { layers: [1, 2], onAir: ['cam2'], next: [] });
  assert.deepEqual(r.errors.map((e) => [e.channel, e.layer, e.code, e.path]), [
    ['main', 10, 'cycle', ['main/10', 'aux/1', 'main/10']],
    ['aux', 1, 'cycle', ['aux/1', 'main/10', 'aux/1']],
  ]);
  assert.equal(r.errors[0].message, 'playout.main.layer.10: a route closes a cycle (main/10 → aux/1 → main/10)');
});

test('cycle: a layer whose route shows its own channel is a loop of one', () => {
  const r = run({ main: chan(0) }, { main: { 10: layer(route('main')), 11: layer(input('cam1')) } });
  assert.deepEqual(r.live('main'), { layers: [10, 11], onAir: ['cam1'], next: [] });
  assert.deepEqual(r.errors.map((e) => [e.layer, e.path]), [[10, ['main/10', 'main/10']]]);
});

test('tally: false: the channel keeps its live record, feeds no input tally, and its inputs count on the tally channel that routes them', () => {
  const r = run(
    { main: chan(0), aux: chan(1, false) },
    {
      main: { 10: layer(input('cam2')), 11: layer(route('aux', { layer: 1 })) },
      aux: { 1: layer(input('cam1')) },
    },
  );
  assert.deepEqual(r.live('aux'), { layers: [1], onAir: ['cam1'], next: [] });
  assert.deepEqual(r.live('main'), { layers: [10, 11], onAir: ['cam1', 'cam2'], next: [] });
  assert.deepEqual(r.tally('cam1'), { program: ['main'], preview: [] }, 'aux feeds no tally');
  assert.deepEqual(r.tally('cam2'), { program: ['main'], preview: [] });
  const alone = run({ aux: chan(0, false) }, { aux: { 1: layer(input('cam1')) } });
  assert.equal(alone.tally('cam1'), undefined);
  assert.deepEqual([...alone.outputs.keys()], ['playout.aux.live']);
});

test('mid-transition: both inputs are on program while a take runs, with no preview; the completed take swaps them', () => {
  const during = (transition) => run({ main: chan(0) }, { main: { 10: layer(input('cam1'), { on: true, visibility: 1, next: input('cam2'), transition }) } });
  const mid = during(RUN);
  assert.deepEqual(mid.live('main'), { layers: [10], onAir: ['cam1', 'cam2'], next: [] });
  assert.deepEqual(mid.tally('cam1'), { program: ['main'], preview: [] });
  assert.deepEqual(mid.tally('cam2'), { program: ['main'], preview: [] });
  assert.deepEqual(during({ manual: true }).live('main').onAir, ['cam1', 'cam2'], 'a T-bar transition is running too');

  const done = run({ main: chan(0) }, { main: { 10: layer(input('cam2'), { on: true, visibility: 1, next: input('cam1') }) } });
  assert.deepEqual(done.live('main'), { layers: [10], onAir: ['cam2'], next: ['cam1'] });
  assert.deepEqual(done.tally('cam1'), { program: [], preview: ['main'] });
  assert.deepEqual(done.tally('cam2'), { program: ['main'], preview: [] });
});

test('next: a preloaded next is the preview, from an input or from a route', () => {
  const r = run({ main: chan(0) }, { main: { 10: layer(input('cam1'), { next: input('cam2') }) } });
  assert.deepEqual(r.live('main'), { layers: [10], onAir: ['cam1'], next: ['cam2'] });
  assert.deepEqual(r.tally('cam1'), { program: ['main'], preview: [] });
  assert.deepEqual(r.tally('cam2'), { program: [], preview: ['main'] });

  const routed = run({ main: chan(0), aux: chan(1) }, { main: { 10: layer({ type: 'color', color: '#000000' }, { next: route('aux') }) }, aux: { 1: layer(input('cam3')) } });
  assert.deepEqual(routed.live('main'), { layers: [10], onAir: [], next: ['cam3'] });
});

test('on and visibility: an off layer, or one at zero visibility, is not on air; an absent on is on', () => {
  const r = run(
    { main: chan(0) },
    {
      main: {
        10: layer(input('cam1'), { on: false }),
        11: layer(input('cam2'), { on: true, visibility: 0 }),
        12: layer(input('cam3'), { visibility: 0.5 }),
      },
    },
  );
  assert.deepEqual(r.live('main'), { layers: [12], onAir: ['cam3'], next: [] });
  assert.deepEqual([...r.outputs.keys()], ['playout.main.live', 'playout.input.cam3.tally']);
});

test('route ranges: layers: [min, max] shows those layers; with layer as well, the intersection', () => {
  const r = run(
    { main: chan(0), aux: chan(1) },
    {
      main: { 10: layer(route('aux', { layers: [2, 3] })), 11: layer(route('aux', { layer: 1, layers: [2, 3] })) },
      aux: { 1: layer(input('cam1')), 2: layer(input('cam2')), 3: layer(input('cam3')) },
    },
  );
  assert.deepEqual(r.live('main'), { layers: [10, 11], onAir: ['cam2', 'cam3'], next: [] });
});

test('PiP composition: a tally: false composition of two input layers routed whole into main layer 10 shows both on program', () => {
  const r = run(
    { main: chan(0), pip: chan(1, false) },
    {
      main: { 10: layer(route('pip')) },
      pip: { 1: layer(input('cam1')), 2: layer(input('cam2')) },
    },
  );
  assert.deepEqual(r.live('pip'), { layers: [1, 2], onAir: ['cam1', 'cam2'], next: [] });
  assert.deepEqual(r.live('main'), { layers: [10], onAir: ['cam1', 'cam2'], next: [] });
  assert.deepEqual(r.tally('cam1'), { program: ['main'], preview: [] }, 'the composition itself feeds no tally');
  assert.deepEqual(r.tally('cam2'), { program: ['main'], preview: [] });
  assert.deepEqual(r.errors, []);

  // background reads the same composed channel; a range selects a layer of the composition.
  const bg = run({ main: chan(0), pip: chan(1, false) }, { main: { 10: layer(route('pip', { background: true })) }, pip: { 1: layer(input('cam1')), 2: layer(input('cam2')) } });
  assert.deepEqual(bg.live('main').onAir, ['cam1', 'cam2']);
  const ranged = run({ main: chan(0), pip: chan(1, false) }, { main: { 10: layer(route('pip', { layers: [2, 2] })) }, pip: { 1: layer(input('cam1')), 2: layer(input('cam2')) } });
  assert.deepEqual(ranged.live('main').onAir, ['cam2']);
  assert.deepEqual(ranged.tally('cam1'), undefined);
});

test('nested composition: a PiP channel routed through another still resolves both inputs, with one visited set', () => {
  const r = run(
    { main: chan(0), pip: chan(1, false), nested: chan(2, false) },
    {
      main: { 10: layer(route('nested')) },
      nested: { 1: layer(route('pip')) },
      pip: { 1: layer(input('cam1')), 2: layer(input('cam2')) },
    },
  );
  assert.deepEqual(r.live('main').onAir, ['cam1', 'cam2']);
  assert.deepEqual(r.tally('cam1'), { program: ['main'], preview: [] });
  assert.deepEqual(r.tally('cam2'), { program: ['main'], preview: [] });
});

test('diffOutputs: a first write writes everything; an unchanged state writes nothing; a change writes and deletes only what moved', () => {
  const first = run({ main: chan(0) }, { main: { 10: layer(input('cam1')) } }).outputs;
  const initial = diffOutputs(new Map(), first);
  assert.deepEqual(initial.writes.map((w) => w.key), ['playout.main.live', 'playout.input.cam1.tally']);
  assert.deepEqual(initial.deletes, []);
  assert.deepEqual(diffOutputs(first, run({ main: chan(0) }, { main: { 10: layer(input('cam1')) } }).outputs), { writes: [], deletes: [] });

  const moved = run({ main: chan(0) }, { main: { 10: layer(input('cam2')) } }).outputs;
  const change = diffOutputs(first, moved);
  assert.deepEqual(change.writes.map((w) => w.key), ['playout.main.live', 'playout.input.cam2.tally']);
  assert.deepEqual(change.deletes, ['playout.input.cam1.tally']);

  // A stored value that differs only in key order is not a change.
  assert.deepEqual(diffOutputs(new Map([['k', { b: 1, a: 2 }]]), new Map([['k', { a: 2, b: 1 }]])), { writes: [], deletes: [] });
});

test('malformed records are ignored, not thrown on', () => {
  assert.deepEqual([...tallyOutputs({}).outputs], []);
  const r = run({ main: chan(0), bad: null }, { main: { 0: layer(input('x')), 10: { live: { producer: 'junk' } }, 11: null, 12: layer({ type: 'route' }) } });
  assert.deepEqual(r.live('main'), { layers: [12], onAir: [], next: [] });
  assert.equal(r.live('bad'), undefined);
  assert.deepEqual(r.errors, []);
});
