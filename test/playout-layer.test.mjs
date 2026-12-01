/**
 * The layer state machine of GSTREAMER.md §3 T24 (ext/playout/server/layer.js): cut, mix, next and play with swap,
 * auto, fade, stop, clear, restart and interruption. The machine is pure, so the tests drive it with events at fixed
 * hub times. The engine is a fake: it reports a side's producer state when the test says so (`L.ready`), and the
 * rig runs the machine through derive.js, whose `gst.*` writes the fake engine answers after a delay the test
 * controls.
 *
 *   node --test test/playout-layer.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { matchSubject } from '../public/subject.js';
import { createDerive } from '../ext/playout/server/derive.js';
import { PRELOAD_TIMEOUT, startLayer, stepLayer, takeConfig } from '../ext/playout/server/layer.js';
import { layerPad } from '../ext/playout/server/names.js';

const T = 1764150000000; // a hub ms
const media = (file, transition) => ({ type: 'media', file, ...(transition ? { transition } : {}) });
const color = (value) => ({ type: 'color', color: value });
const SWAP = { style: 'mix', duration: 500, easing: 'linear', swap: true };
const MIX = { style: 'mix', duration: 500, easing: 'linear' };
const other = (side) => (side === 'a' ? 'b' : 'a');

/** A layer driven by events: `step(event, at)` applies one and keeps the state, the mixer and the changes. */
function layer(stored = {}, at = T, opts) {
  const r = startLayer(stored, at, opts);
  const L = { state: r.state, mixer: r.mixer, changes: r.changes };
  L.step = (event, when) => {
    const next = stepLayer(L.state, event, when);
    Object.assign(L, { state: next.state, mixer: next.mixer, changes: next.changes });
    return next.changes;
  };
  L.back = () => other(L.state.front);
  /** The engine reports the back side's graph as preloaded (paused on its first frame), or playing. */
  L.ready = (when, state = 'paused') => L.step({ type: 'graph', side: L.back(), state, duration: 10 }, when);
  return L;
}

/** The layer keys after a list of changes (the keys a store would hold): prop → value. */
const keysAfter = (changes, keys = {}) => {
  const out = { ...keys };
  for (const c of changes) {
    if (c.op === 'delete') delete out[c.prop];
    else out[c.prop] = c.value;
  }
  return out;
};
const find = (changes, prop) => changes.find((c) => c.prop === prop);

test('a cut onto an empty layer waits for its preload, then cuts with no tween', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: media('a.mp4') }, T);
  assert.equal(L.state.air.producer, null, 'the picture is not switched before the preload is ready');
  assert.equal(L.mixer.sides[L.back()].producer.file, 'a.mp4', 'the producer is preloaded on the back side');
  assert.equal(L.mixer.sides[L.back()].state, 'paused', 'a clip preloads paused on its first frame');
  const changes = L.ready(T + 40);
  assert.equal(L.state.air.producer.file, 'a.mp4', 'the engine reported the preload: the cut takes');
  assert.equal(L.mixer.transition.style, 'cut');
  assert.equal(L.mixer.transition.position, 0, 'the mixer rests on the picture');
  assert.equal(L.mixer.at, undefined, 'a cut has no tween');
  assert.equal(find(changes, 'producer'), undefined, 'the client wrote the producer key already');
  const live = find(changes, 'live').value;
  assert.equal(live.producer.file, 'a.mp4');
  assert.equal(live.next, null);
  assert.equal(live.transition, null);
  assert.equal(live.startedAt, T + 40, 'the clip plays from its first frame at the cut');
});

test('a take waits for its preload at most PRELOAD_TIMEOUT, then takes anyway', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: media('a.mp4') }, T);
  L.step({ type: 'tick' }, T + PRELOAD_TIMEOUT - 1);
  assert.equal(L.state.air.producer, null, 'still waiting just before the timeout');
  L.step({ type: 'tick' }, T + PRELOAD_TIMEOUT);
  assert.equal(L.state.air.producer.file, 'a.mp4', 'the timeout takes it');
});

test('a producer without a graph of its own takes at once', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: color('#112233') }, T);
  assert.equal(L.state.air.producer.color, '#112233');
});

test('mix: the fader drives the transition, reaching 1 completes the take, going back to 0 cancels it', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: color('#000000') }, T);
  L.step({ type: 'write', prop: 'next', value: media('b.mp4') }, T + 10);
  L.ready(T + 20);
  const front = L.state.front;

  L.step({ type: 'write', prop: 'mix', value: 0.4 }, T + 30);
  assert.equal(L.mixer.transition.position, 0.4, 'the fader sets the position directly');
  assert.equal(L.mixer.at, undefined, 'no tween: the position follows the fader');
  assert.deepEqual(L.state.take.phase, 'manual');
  assert.deepEqual(L.mixer.sides[L.back()].producer.file, 'b.mp4');
  assert.deepEqual(find(L.step({ type: 'tick' }, T + 31) ?? [], 'live'), undefined, 'nothing new is written by a tick');
  assert.deepEqual(L.step({ type: 'write', prop: 'mix', value: 0.4 }, T + 35), [], 'the same value writes nothing');

  const cancelled = L.step({ type: 'write', prop: 'mix', value: 0 }, T + 40);
  assert.equal(L.state.take, null, 'going back to 0 cancels the take');
  assert.equal(L.mixer.transition.position, 0);
  assert.equal(L.state.air.producer.type, 'color', 'the picture stays');
  assert.equal(L.state.back.producer.file, 'b.mp4', 'next stays staged');
  assert.equal(find(cancelled, 'producer'), undefined, 'nothing was written for the producer key');
  assert.equal(find(cancelled, 'live').value.transition, null);

  L.step({ type: 'write', prop: 'mix', value: 0.5 }, T + 50);
  const done = L.step({ type: 'write', prop: 'mix', value: 1 }, T + 60);
  assert.equal(L.state.air.producer.file, 'b.mp4', 'reaching 1 completes the take');
  assert.equal(L.state.front, other(front), 'the sides swapped');
  assert.equal(find(done, 'producer').value.file, 'b.mp4');
  assert.equal(find(done, 'next').value, null, 'a take of next consumes it');
  assert.equal(L.state.back.producer, null);
  assert.equal(L.mixer.transition.position, 0, 'the mixer rests on the new picture');
});

test('next, then play with swap: the old picture goes to next when the take ends', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: media('a.mp4') }, T);
  L.ready(T + 10);
  const front = L.state.front;
  L.step({ type: 'write', prop: 'next', value: media('b.mp4', SWAP) }, T + 20);
  L.ready(T + 40);
  assert.equal(L.state.back.producer.file, 'b.mp4', 'next is preloaded on the back side');
  assert.equal(L.mixer.sides[L.back()].state, 'paused');

  L.step({ type: 'command', name: 'play' }, T + 100);
  assert.equal(L.state.take.phase, 'run', 'the preload is ready, so the transition runs');
  assert.equal(L.mixer.transition.position, 1, 'the transition tweens to the incoming side');
  assert.equal(L.mixer.transition.duration, 500);
  assert.equal(L.mixer.transition.easing, 'linear');
  assert.equal(L.mixer.at, T + 100, 'the tween starts at the take');
  assert.equal(L.state.air.producer.file, 'a.mp4', 'the outgoing picture stays on air until the end');
  assert.equal(L.mixer.sides[L.back()].state, 'playing', 'the incoming plays from its first frame');
  assert.equal(L.mixer.sides[front].state, 'playing');

  const mid = L.step({ type: 'tick' }, T + 300);
  assert.equal(mid.length, 0, 'nothing is written while the transition runs');

  const done = L.step({ type: 'tick' }, T + 600);
  assert.equal(L.state.air.producer.file, 'b.mp4', 'the transition completed');
  assert.equal(L.state.front, other(front), 'the sides swapped, the graphs stayed');
  assert.equal(find(done, 'producer').value.file, 'b.mp4');
  assert.equal(find(done, 'next').value.file, 'a.mp4', 'with swap, the old picture is next');
  assert.equal(L.state.back.producer.file, 'a.mp4', 'and is preloaded again');
  assert.equal(L.mixer.transition.position, 0);
  assert.equal(L.mixer.at, undefined);
  const live = find(done, 'live').value;
  assert.equal(live.producer.file, 'b.mp4');
  assert.equal(live.next.file, 'a.mp4');
  assert.equal(live.transition, null);
});

test('two AUTO takes with the bus transition: each take stages the outgoing picture as next', () => {
  const L = layer({ transition: { value: SWAP, updated: T } });
  L.step({ type: 'write', prop: 'producer', value: media('a.mp4') }, T);
  L.ready(T + 10);
  L.step({ type: 'write', prop: 'next', value: media('b.mp4') }, T + 20);
  L.ready(T + 40);
  L.step({ type: 'command', name: 'play' }, T + 100);
  const first = L.step({ type: 'tick' }, T + 600);
  assert.equal(find(first, 'producer').value.file, 'b.mp4');
  assert.equal(find(first, 'next').value.file, 'a.mp4', 'the first AUTO puts the old program on next');
  assert.equal(find(first, 'live').value.next.file, 'a.mp4');
  L.ready(T + 610);
  L.step({ type: 'write', prop: 'next', value: media('c.mp4') }, T + 620);
  L.ready(T + 640);
  L.step({ type: 'command', name: 'play' }, T + 700);
  const second = L.step({ type: 'tick' }, T + 1200);
  assert.equal(find(second, 'producer').value.file, 'c.mp4');
  assert.equal(find(second, 'next').value.file, 'b.mp4', 'the second AUTO stages the picture it replaced');
  assert.equal(find(second, 'live').value.next.file, 'b.mp4');
});

test('repeated CUTs keep the staged picture: the outgoing take does not carry its transition into next', () => {
  const L = layer({ transition: { value: SWAP, updated: T } });
  // A program click writes the source with its own cut transition (no `swap`), as the Switcher's PGM buttons do.
  L.step({ type: 'write', prop: 'producer', value: media('a.mp4', { style: 'cut', duration: 0, easing: 'linear' }) }, T);
  L.ready(T + 10);
  L.step({ type: 'write', prop: 'next', value: media('b.mp4') }, T + 20);
  L.ready(T + 30);

  const first = L.step({ type: 'command', name: 'cut' }, T + 100);
  assert.equal(L.state.air.producer.file, 'b.mp4', 'the first CUT takes next');
  assert.equal(find(first, 'next').value.file, 'a.mp4', 'the replaced picture goes to preview');
  assert.equal(find(first, 'next').value.transition, undefined, 'the old take config is not part of the source');

  // The second CUT must swap too: the bus transition, not the old program take's `cut`.
  L.ready(T + 110);
  const second = L.step({ type: 'command', name: 'cut' }, T + 200);
  assert.equal(L.state.air.producer.file, 'a.mp4', 'the second CUT takes the staged picture');
  assert.equal(find(second, 'next').value.file, 'b.mp4', 'and stages the one it replaced: preview does not vanish');
});

test('a CUT can be given its transition explicitly, for a stage that carries one', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: color('#000000') }, T);
  L.step({ type: 'write', prop: 'next', value: { ...media('b.mp4'), transition: { style: 'mix', duration: 400, easing: 'linear' } } }, T + 10);
  L.ready(T + 20);
  L.step({ type: 'command', name: 'cut', arg: { transition: { ...SWAP, style: 'dip' } } }, T + 100);
  assert.equal(L.state.air.producer.file, 'b.mp4', 'a cut lands at once even with a transition argument');
  assert.equal(L.state.back.producer.color, '#000000', 'the bus swap still stages the replaced picture');
});

test('auto: the end of the picture takes next, and nothing happens without auto', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: media('a.mp4') }, T);
  L.ready(T + 10);
  const front = L.state.front;
  L.step({ type: 'write', prop: 'next', value: { ...media('b.mp4'), auto: true } }, T + 20);
  L.ready(T + 30);
  L.step({ type: 'eos', side: other(front) }, T + 400);
  assert.equal(L.state.air.producer.file, 'a.mp4', 'the end of the back side is not the picture');
  const changes = L.step({ type: 'eos', side: front }, T + 500);
  assert.equal(L.state.air.producer.file, 'b.mp4', 'the picture ended: next takes');
  assert.equal(find(changes, 'producer').value.file, 'b.mp4', 'the auto flag is not part of the producer');
  assert.equal(find(changes, 'next').value, null);

  const L2 = layer();
  L2.step({ type: 'write', prop: 'producer', value: media('a.mp4') }, T);
  L2.ready(T + 10);
  L2.step({ type: 'write', prop: 'next', value: media('b.mp4') }, T + 20);
  L2.ready(T + 30);
  assert.deepEqual(L2.step({ type: 'eos', side: L2.state.front }, T + 500), [], 'without auto the end changes nothing');
  assert.equal(L2.state.air.producer.file, 'a.mp4');
});

test('fade: the visibility fades from where it stands, and the fade record ends with its time', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: color('#00ff00') }, T);
  L.step({ type: 'write', prop: 'fade', value: { duration: 300, easing: 'linear' } }, T + 5);
  const off = L.step({ type: 'write', prop: 'on', value: false }, T + 100);
  assert.deepEqual(find(off, 'live').value.fade, { from: 1, to: 0, startedAt: T + 100, duration: 300, easing: 'linear' });
  assert.equal(find(off, 'live').value.visible, false);
  const on = L.step({ type: 'write', prop: 'on', value: true }, T + 250);
  assert.equal(find(on, 'live').value.fade.from, 0.5, 'a fade back from the middle starts where it stands');
  assert.equal(find(on, 'live').value.fade.to, 1);
  const done = L.step({ type: 'tick' }, T + 550);
  assert.equal(find(done, 'live').value.fade, null, 'the fade ends');
});

test('stop: the picture goes to nothing with its transition, and with swap it goes to next', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: media('a.mp4') }, T);
  L.ready(T + 10);
  const front = L.state.front;
  L.step({ type: 'write', prop: 'transition', value: { style: 'mix', duration: 400, easing: 'linear', swap: true } }, T + 20);
  L.step({ type: 'command', name: 'stop' }, T + 100);
  assert.equal(L.state.take.phase, 'run', 'nothing to preload: the transition runs at once');
  assert.equal(L.state.air.producer.file, 'a.mp4', 'the picture is still on air');
  const done = L.step({ type: 'tick' }, T + 500);
  assert.equal(L.state.air.producer, null, 'the layer is empty');
  assert.equal(find(done, 'producer').value, null);
  assert.equal(find(done, 'next').value.file, 'a.mp4', 'with swap the picture is next');
  assert.equal(L.state.front, other(front));
});

test('clear deletes every key of the layer, and its LayerLive record', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: color('#ff0000') }, T);
  L.step({ type: 'write', prop: 'on', value: false }, T + 10);
  L.step({ type: 'write', prop: 'transform', value: { x: 0.5 } }, T + 20);
  L.step({ type: 'write', prop: 'next', value: media('b.mp4') }, T + 30);
  const keys = { producer: color('#ff0000'), on: false, transform: { x: 0.5 }, next: media('b.mp4') };
  const changes = L.step({ type: 'command', name: 'clear' }, T + 50);
  assert.deepEqual(changes.map((c) => `${c.op} ${c.prop}`).sort(), ['delete live', 'delete next', 'delete on', 'delete producer', 'delete transform']);
  assert.deepEqual(keysAfter(changes, keys), {});
  assert.equal(L.state.air.producer, null);
  assert.equal(L.state.back.producer, null);
  assert.equal(L.mixer.sides.a.producer, null);
  assert.equal(L.mixer.sides.b.producer, null);
  assert.equal(L.mixer.transition.position, 0);
});

test('restart: a running take that ran out completes; one still running resumes at its origin', () => {
  const stored = {
    producer: { value: media('a.mp4'), updated: T - 2000 },
    next: { value: media('b.mp4', SWAP), updated: T - 1900 },
    live: {
      value: {
        producer: media('a.mp4'),
        next: media('b.mp4', SWAP),
        front: 'a',
        visible: true,
        inputs: [],
        transition: { style: 'mix', startedAt: T, duration: 500, easing: 'linear' },
        fade: null,
        tweens: {},
        file: 'a.mp4',
        paused: false,
        position: 0,
        startedAt: T - 2000,
        start: 0,
        end: 0,
        loop: false,
        speed: 1,
        duration: 8,
      },
      updated: T - 1800,
    },
  };
  const running = layer(stored, T + 100);
  assert.equal(running.state.take.phase, 'run', 'still running: it resumes');
  assert.equal(running.mixer.transition.position, 1);
  assert.equal(running.mixer.at, T, 'the tween keeps the origin it had');
  assert.equal(running.mixer.transition.duration, 500);
  assert.equal(running.state.air.producer.file, 'a.mp4');
  assert.equal(running.mixer.sides[running.back()].producer.file, 'b.mp4');
  assert.deepEqual(running.changes, [], 'a restart that changes nothing writes nothing');

  const done = layer(stored, T + 700);
  assert.equal(done.state.take, null, 'the transition ran out while playout was down');
  assert.equal(done.state.air.producer.file, 'b.mp4', 'so the incoming is on air');
  assert.equal(done.state.back.producer.file, 'a.mp4', 'with swap the old picture is preloaded as next');
  assert.equal(find(done.changes, 'producer').value.file, 'b.mp4');
  assert.equal(find(done.changes, 'next').value.file, 'a.mp4');
  assert.equal(find(done.changes, 'live').value.transition, null);
});

test('restart: a producer key that differs from the picture is restored, not taken', () => {
  const stored = {
    producer: { value: media('new.mp4'), updated: T - 100 },
    live: { value: { producer: media('a.mp4'), next: null, front: 'a', visible: true, inputs: [], transition: null, fade: null, tweens: {} }, updated: T - 200 },
  };
  const L = layer(stored, T);
  assert.equal(L.state.air.producer.file, 'a.mp4', 'the picture stays');
  assert.equal(L.state.take, null, 'no take starts');
  assert.equal(find(L.changes, 'producer').value.file, 'a.mp4', 'the key is restored to the picture');
});

test('restart: the picture on side b keeps its side (the front is the caller\'s)', () => {
  const L = layer({ producer: { value: color('#123456'), updated: T } }, T, { front: 'b' });
  assert.equal(L.mixer.front, 'b');
  assert.equal(L.mixer.sides.b.producer.color, '#123456');
  assert.equal(L.mixer.sides.a.producer, null);
});

test('restart: LayerLive remembers the side the picture was on', () => {
  const stored = {
    producer: { value: color('#123456'), updated: T },
    live: {
      value: { producer: color('#123456'), next: null, front: 'b', visible: true, inputs: [], transition: null, fade: null, tweens: {} },
      updated: T,
    },
  };
  // The caller's default is a: the stored side must win, or the restart would re-plug both producers.
  const L = layer(stored, T);
  assert.equal(L.mixer.front, 'b');
  assert.equal(L.mixer.sides.b.producer.color, '#123456');
  assert.equal(L.mixer.sides.a.producer, null);
  assert.deepEqual(L.changes, [], 'a restart that changes nothing writes nothing');
});

test('a new take interrupts one that runs: the newest take wins and the transition holds where it stands', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: media('a.mp4') }, T);
  L.ready(T + 10);
  L.step({ type: 'write', prop: 'next', value: media('b.mp4', MIX) }, T + 20);
  L.ready(T + 30);
  L.step({ type: 'command', name: 'play' }, T + 100);
  assert.equal(L.state.take.phase, 'run');

  // 200 ms into the 500 ms transition, a producer write takes p.mp4 with a 400 ms mix.
  L.step({ type: 'write', prop: 'producer', value: media('p.mp4', { style: 'mix', duration: 400, easing: 'linear' }) }, T + 300);
  assert.equal(L.state.take.phase, 'wait', 'the new take waits for its preload');
  assert.ok(Math.abs(L.mixer.transition.position - 0.4) < 1e-9, `the position holds at 0.4, is ${L.mixer.transition.position}`);
  assert.equal(L.mixer.at, undefined, 'held: no tween while it waits');
  assert.equal(L.state.back.producer.file, 'p.mp4', 'the new incoming replaces the old one on the back side');

  L.ready(T + 320);
  assert.equal(L.state.take.phase, 'run', 'ready: the new transition starts from the held position');
  assert.equal(L.mixer.at, T + 320);
  assert.equal(L.mixer.transition.duration, 400);
  const done = L.step({ type: 'tick' }, T + 720);
  assert.equal(L.state.air.producer.file, 'p.mp4', 'the newest take is on air');
  assert.equal(L.state.back.producer.file, 'b.mp4', 'next was not taken by a producer write, so it is preloaded again');
  assert.equal(find(done, 'next'), undefined, 'next is unchanged');
});

test('a fader moved during a timed take takes it over', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: color('#000000') }, T);
  L.step({ type: 'write', prop: 'next', value: media('b.mp4', MIX) }, T + 5);
  L.ready(T + 10);
  L.step({ type: 'command', name: 'play' }, T + 100);
  L.step({ type: 'write', prop: 'mix', value: 0.2 }, T + 150);
  assert.equal(L.state.take.phase, 'manual');
  assert.equal(L.mixer.transition.position, 0.2);
  assert.equal(L.mixer.at, undefined, 'the fader holds the position directly');
});

test('transform tweens: LayerLive carries the tween until its time has run out', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: color('#000000') }, T);
  const moved = L.step({ type: 'write', prop: 'transform', value: { x: 0.5, tween: { duration: 400, easing: 'linear' } } }, T + 10);
  const tw = find(moved, 'live').value.tweens.transform;
  assert.equal(tw.to.x, 0.5);
  assert.equal(tw.startedAt, T + 10);
  assert.equal(tw.duration, 400);
  const done = L.step({ type: 'tick' }, T + 410);
  assert.deepEqual(find(done, 'live').value.tweens, {});
});

test('pause freezes the playhead, and resuming carries on from it', () => {
  const L = layer();
  L.step({ type: 'write', prop: 'producer', value: media('a.mp4') }, T);
  L.ready(T + 10);
  const paused = L.step({ type: 'command', name: 'pause' }, T + 2010);
  assert.equal(find(paused, 'paused').value, true);
  assert.equal(find(paused, 'position').value, 2, 'the position is the playhead at the pause');
  assert.equal(L.state.air.transport.paused, true);
  const resumed = L.step({ type: 'command', name: 'pause' }, T + 5000);
  assert.equal(find(resumed, 'paused').value, false);
  assert.equal(L.state.air.transport.position, 2);
  assert.equal(L.state.air.transport.origin, T + 5000);
  assert.equal(find(resumed, 'live').value.position, 2);
});

test('the machine checks its inputs', () => {
  assert.throws(() => stepLayer(layer().state, { type: 'write', prop: 'on', value: true }, Number.NaN), TypeError);
  assert.throws(() => stepLayer(layer().state, { type: 'nope' }, T), TypeError);
  assert.throws(() => stepLayer(layer().state, { type: 'command', name: 'grid' }, T), TypeError);
  assert.deepEqual(takeConfig(null), { style: 'cut', duration: 0, easing: 'linear', color: undefined, wipe: undefined, swap: false });
  assert.equal(takeConfig({ style: 'mix', swap: true }).duration, 500, 'the schema default');
});

// ── the rig: the machine through derive.js into gst keys, with a fake engine that answers after `delay` ──

const FILES = '/studio/files';
const HTTP = 'http://127.0.0.1:8080';
const STATUS = {
  version: '0.1.0',
  gstreamer: '1.28.9',
  gpu: { backend: 'metal', adapter: 'Apple M', software: false },
  browser: 'wpe',
  elements: {},
  encoders: { video: ['vtenc_h264_hw'], audio: ['avenc_aac'] },
};
const CHANNEL = { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true };
const clone = (v) => JSON.parse(JSON.stringify(v));

/**
 * A layer on channel `main`, layer 10, in a store (the KV of derive.js and of the layer's keys). The engine answers each
 * graph spec that playout writes: after `delay` ms of hub time it reports the spec's state (`playing` or `paused`) as the
 * graph's status and sends it to the machine as a graph event, as the engine would on `gst.event`.
 */
function rig({ delay = 40, at = T } = {}) {
  let now = at;
  const store = new Map(); // key → { value, updated }
  const put = (key, value) => store.set(key, { value: clone(value), updated: now });
  const kv = {
    async get(key) {
      return store.has(key) ? clone(store.get(key).value) : undefined;
    },
    async keys(pattern) {
      return [...store.keys()].filter((k) => matchSubject(pattern, k)).sort();
    },
    async put(key, value) {
      put(key, value);
      return { ok: true };
    },
    async set(key, value) {
      put(key, value);
      return { ok: true };
    },
    async delete(key) {
      store.delete(key);
      return { ok: true };
    },
  };
  const derive = createDerive(kv, { now: () => now, filesDir: FILES, httpUrl: HTTP });
  put('gst.status', STATUS);
  put('gst.devices', []);
  put('channel.playout.main', CHANNEL);
  const layerKey = (prop) => `playout.main.layer.10.${prop}`;
  const L = layer({}, at);
  const seen = new Map(); // graph id → canon text of the spec the engine last answered
  const pending = []; // { at, side, state, key }
  const ids = (spec) => `gst.producer.ly=main=10=${spec}`;

  const sync = async () => {
    await derive.sync(new Map(store), { mixers: new Map([['main.10', L.mixer]]) });
    for (const [key, entry] of store) {
      const m = /^gst\.producer\.ly=main=10=([ab])$/.exec(key);
      if (!m) continue;
      const side = m[1];
      const transport = store.get(`gst.producer.ly=main=10=${side}.transport`)?.value;
      // A producer with a holding transport starts PAUSED; without one it plays.
      const state = transport && transport.paused !== false ? 'paused' : 'playing';
      const text = `${JSON.stringify(entry.value)}|${state}`;
      if (seen.get(side) === text) continue;
      seen.set(side, text);
      pending.push({ at: now + delay, side, state, key: `gst.producer.ly=main=10=${side}.status` });
    }
  };
  /** Applies a machine result: its changes go to the layer's keys. */
  const apply = (changes) => {
    for (const c of changes) {
      if (c.op === 'delete') store.delete(layerKey(c.prop));
      else put(layerKey(c.prop), c.value);
    }
  };
  const feed = async (event, when = now) => {
    const r = stepLayer(L.state, event, when);
    Object.assign(L, { state: r.state, mixer: r.mixer, changes: r.changes });
    apply(r.changes);
    await sync();
  };
  return {
    store,
    L,
    keysOf: () => Object.fromEntries([...store].filter(([k]) => k.startsWith('playout.main.layer.10.')).map(([k, e]) => [k.slice(22), e.value])),
    get now() {
      return now;
    },
    /** A client's write to a layer key (the KV write), then the machine's answer. */
    async write(prop, value) {
      put(layerKey(prop), value);
      await feed({ type: 'write', prop, value });
    },
    async command(name, arg = null) {
      await feed({ type: 'command', name, arg });
    },
    async eos(side) {
      await feed({ type: 'eos', side });
    },
    /** Moves the clock in 10 ms steps: engine answers that are due, then the machine's tick. */
    async advance(ms) {
      for (let step = 0; step < ms / 10; step++) {
        now += 10;
        for (const p of pending.filter((x) => x.at <= now)) {
          pending.splice(pending.indexOf(p), 1);
          put(p.key, { state: p.state, since: now, duration: 8 });
          await feed({ type: 'graph', side: p.side, state: p.state, duration: 8 }, now);
        }
        await feed({ type: 'tick' }, now);
      }
    },
    sync,
    ids,
    layerKey,
  };
}

test('through derive: a cut, then next and play with swap reach the engine as gst primitive keys', async () => {
  const r = rig({ delay: 40 });
  await r.write('producer', media('a.mp4'));
  await r.advance(100);
  assert.equal(r.L.state.air.producer.file, 'a.mp4', 'the engine preloaded it, so it cut in');
  const frontA = r.L.state.front;
  const pad = (side) => `gst.channel.main.prop.mix.${layerPad(10, side)}.transition`;
  assert.equal(r.store.get(pad(frontA)).value.values['transition-style'], 'cut', 'the transition is on the picture pad');

  await r.write('next', media('b.mp4', SWAP));
  await r.advance(100);
  assert.equal(r.store.get(`${r.ids(other(frontA))}.status`).value.state, 'paused', 'the next clip is preloaded paused on the back side');
  assert.match(r.store.get(r.ids(other(frontA))).value.pipeline, /b\.mp4/);

  await r.command('play');
  await r.advance(200);
  const running = r.store.get(pad(frontA)).value.values;
  assert.equal(running['transition-position'], 1, 'the transition tweens to the incoming side');
  assert.equal(r.store.get(pad(frontA)).value.tween.duration, 500);
  assert.equal(r.store.get(`${r.ids(other(frontA))}.status`).value.state, 'playing', 'the incoming plays');

  await r.advance(400);
  const frontB = other(frontA);
  assert.equal(r.L.state.front, frontB, 'the sides swapped');
  assert.equal(r.store.get(pad(frontB)).value.values['transition-position'], 0, 'the picture pad rests at 0');
  assert.equal(r.store.get(pad(frontA)), undefined, 'the old picture pad no longer carries the transition');
  assert.equal(r.store.get(`${r.ids(frontB)}.status`).value.state, 'playing', 'the new picture is on the swapped side');
  assert.equal(r.store.get(`${r.ids(frontA)}.status`).value.state, 'paused', 'and the old one preloads paused on the other');
  assert.equal(r.keysOf().producer.file, 'b.mp4');
  assert.equal(r.keysOf().next.file, 'a.mp4');
});

test('through derive: a single take with a long preload still ends at the timeout, not before', async () => {
  const r = rig({ delay: PRELOAD_TIMEOUT + 500 }); // an engine that is slower than the timeout
  await r.write('producer', media('slow.mp4'));
  await r.advance(PRELOAD_TIMEOUT - 100);
  assert.equal(r.L.state.air.producer, null);
  await r.advance(200);
  assert.equal(r.L.state.air.producer.file, 'slow.mp4', 'the take goes ahead after the timeout');
});

test('owner set: a next write is applied and the key itself is written', () => {
  const L = layer();
  const changes = L.step({ type: 'set', prop: 'next', value: media('b.mp4') }, T);
  assert.equal(L.state.back.producer.file, 'b.mp4');
  assert.deepEqual(find(changes, 'next')?.value, media('b.mp4'));
});

test('owner take: the producer key is written, and a scheduled take waits for its hub instant', () => {
  const L = layer();
  const changes = L.step({ type: 'take', producer: media('a.mp4'), startAt: T + 500 }, T);
  assert.deepEqual(find(changes, 'producer')?.value, media('a.mp4'));
  assert.equal(L.state.air.producer, null, 'the picture does not switch before the scheduled instant');
  L.ready(T + 20, 'paused');
  assert.equal(L.state.air.producer, null, 'a ready preload still waits');
  L.step({ type: 'tick' }, T + 499);
  assert.equal(L.state.air.producer, null);
  const at = L.step({ type: 'tick' }, T + 500);
  assert.equal(L.state.air.producer.file, 'a.mp4', 'the clip starts on its instant, not on the tick that saw it');
  assert.equal(find(at, 'live').value.startedAt, T + 500, 'the clip transport origin is the scheduled time');
});

test('owner take: a scheduled mix starts its tween at the hub instant and completes on its duration', () => {
  const L = layer();
  L.step({ type: 'take', producer: color('#000000') }, T);
  const changes = L.step({ type: 'take', producer: media('b.mp4'), transition: { style: 'mix', duration: 200, easing: 'linear' }, startAt: T + 500 }, T + 10);
  assert.deepEqual(find(changes, 'producer')?.value, media('b.mp4'));
  L.ready(T + 20, 'paused');
  L.step({ type: 'tick' }, T + 500);
  assert.equal(L.mixer.transition.position, 1);
  assert.equal(L.mixer.at, T + 500, 'the transition tween starts at the cut point');
  assert.equal(L.mixer.transition.duration, 200);
  assert.equal(L.state.air.producer.type, 'color', 'still mixing');
  L.step({ type: 'tick' }, T + 700);
  assert.equal(L.state.air.producer.file, 'b.mp4');
  assert.equal(find(L.step({ type: 'tick' }, T + 701), 'live'), undefined, 'nothing new after completion');
});

test('owner take: nextRef is consumed while next still holds it, and preserved when next moved on', () => {
  const L = layer();
  L.step({ type: 'take', producer: color('#000000') }, T);
  L.step({ type: 'set', prop: 'next', value: media('b.mp4') }, T + 10);
  const changes = L.step({ type: 'take', producer: media('b.mp4'), nextRef: media('b.mp4') }, T + 20);
  assert.deepEqual(find(changes, 'producer')?.value, media('b.mp4'));
  const done = L.ready(T + 30, 'paused');
  assert.equal(L.state.air.producer.file, 'b.mp4');
  assert.equal(find(done, 'next')?.value, null, 'the represented next is consumed');

  const R = layer();
  R.step({ type: 'take', producer: color('#000000') }, T);
  R.step({ type: 'set', prop: 'next', value: media('b.mp4') }, T + 10);
  R.step({ type: 'take', producer: media('c.mp4'), nextRef: media('b.mp4') }, T + 20);
  R.step({ type: 'set', prop: 'next', value: media('d.mp4') }, T + 25);
  const later = R.ready(T + 30, 'paused');
  assert.equal(R.state.air.producer.file, 'c.mp4');
  assert.equal(find(later, 'next'), undefined, 'a next that no longer matches the reference is kept');
  assert.equal(R.state.keys.next.file, 'd.mp4');
});
