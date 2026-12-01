/**
 * The layer mapping of GSTREAMER.md §3 T22: layer keys → the channel layer runtime record (`layers.js`) and
 * the clip transport → the engine's Transport record (transport.js). Pure functions, no hub.
 *
 *   node --test ext/playout/test/playout-layers.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mediaElapsed } from '../../../public/media-channel.js';
import {
  colorToUint,
  layerRuntime,
  lookGroup,
  transformGroup,
  transitionGroup,
  visibilityGroup,
  wipeGroup,
} from '../server/layers.js';
import { layerTransport, transportKey, transportRecord } from '../server/transport.js';

const T = 1764150000000.5; // a hub ms write time
const GROUPS = ['transform', 'look', 'visibility', 'transition'];

/** The runtime record flattened to `{ key: '<pad|element>.<group>', value }` for the assertions below. */
function flatten(runtime) {
  const out = [];
  for (const [pad, groups] of Object.entries(runtime.pads.mix)) for (const [group, value] of Object.entries(groups)) out.push({ key: `${pad}.${group}`, value });
  for (const [element, groups] of Object.entries(runtime.elements)) for (const [group, value] of Object.entries(groups)) out.push({ key: `${element}.${group}`, value });
  return out;
}
const layerGroups = (channel, layer, state, times, opts) => flatten(layerRuntime(channel, layer, state, times, opts));

/** The value names the groups may write: the pad properties the engine implements (GSTREAMER.md §2.4). */
const ENGINE_PAD_PROPS = new Set([
  'x', 'y', 'width', 'height', 'anchor-x', 'anchor-y', 'rotation',
  'crop-left', 'crop-top', 'crop-right', 'crop-bottom',
  'opacity', 'visibility', 'blend',
  'transition-style', 'transition-position', 'transition-color', 'wipe-pattern', 'wipe-softness', 'wipe-border', 'wipe-border-color', 'transition-reverse',
]);

test('key shape: pads sink_2n (a) and sink_2n+1 (b), wipe and audio elements by layer and side', () => {
  const runtime = layerRuntime('main', 10);
  assert.ok(runtime.pads.mix.sink_20.transform);
  assert.ok(runtime.pads.mix.sink_21.look);
  assert.ok(runtime.elements.wipe_10_a.wipe);
  const keys = layerGroups('main', 10).map((e) => e.key);
  assert.deepEqual(keys.sort(), [
    'sink_20.identity', 'sink_20.transform', 'sink_20.look', 'sink_20.visibility', 'sink_20.transition',
    'sink_21.identity', 'sink_21.transform', 'sink_21.look', 'sink_21.visibility',
    'wipe_10_a.wipe', 'wipe_10_b.wipe',
  ].sort());
  assert.deepEqual([...new Set(keys.map((k) => k.split('.').pop()))].sort(), [...GROUPS, 'wipe', 'identity'].sort());
  // Only the front pad carries the transition (§2.4), and `sides` narrows the pads.
  assert.deepEqual(layerGroups('main', 2, {}, {}, { sides: ['b'] }).map((e) => e.key), ['sink_5.identity', 'sink_5.transform', 'sink_5.look', 'sink_5.visibility', 'wipe_2_b.wipe']);
});

test('every property is a §2.4 engine name and belongs to exactly one group', () => {
  const full = layerGroups('main', 1, {
    transform: { x: 0.1, y: 0.2, width: 0.5, height: 0.5, anchorX: 0.5, anchorY: 0.5, rotation: 45, crop: { left: 0.1, top: 0, right: 0, bottom: 0 }, opacity: 0.5 },
    blend: 'screen',
    on: true,
    transition: { style: 'wipe', position: 0.5, color: '#ff0000', wipe: { pattern: 2 } },
  }, {}, { sides: ['a'] });
  const owner = new Map();
  for (const { key, value } of full) {
    const group = key.split('.').pop();
    if (group === 'wipe' || group === 'identity') continue; // the shader's uniforms and the identity are not §2.4 pad properties
    for (const prop of Object.keys(value.values)) {
      assert.ok(ENGINE_PAD_PROPS.has(prop), `${prop} is a §2.4 pad property`);
      assert.ok(!owner.has(prop), `${prop} is in ${owner.get(prop)} and ${group}`);
      owner.set(prop, group);
    }
  }
  assert.equal(owner.size, ENGINE_PAD_PROPS.size, `every pad property is mapped: missing ${[...ENGINE_PAD_PROPS].filter((p) => !owner.has(p))}`);
});

test('transform: every field → its engine name (normalized, degrees, crop fractions)', () => {
  const g = transformGroup({
    x: 0.25, y: -0.1, width: 0.5, height: 0.4, anchorX: 0.5, anchorY: 1, rotation: -30,
    crop: { left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 },
    opacity: 0.3,
  });
  assert.deepEqual(g, {
    values: {
      x: 0.25, y: -0.1, width: 0.5, height: 0.4, 'anchor-x': 0.5, 'anchor-y': 1, rotation: -30,
      'crop-left': 0.1, 'crop-top': 0.2, 'crop-right': 0.3, 'crop-bottom': 0.4,
    },
  });
  assert.ok(!('opacity' in g.values), 'opacity is in look, not transform');
  const flat = transformGroup({ x: 0, y: 0, width: 1, height: 1, anchorX: 0, anchorY: 0, rotation: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 }, opacity: 1 });
  assert.deepEqual(flat.values, { x: 0, y: 0, width: 1, height: 1, 'anchor-x': 0, 'anchor-y': 0, rotation: 0, 'crop-left': 0, 'crop-top': 0, 'crop-right': 0, 'crop-bottom': 0 });
});

test('look: opacity (from transform) and blend; visibility is its own group from on/fade', () => {
  assert.deepEqual(lookGroup({ opacity: 0.4 }, 'multiply'), { values: { opacity: 0.4, blend: 'multiply' } });
  for (const blend of ['normal', 'add', 'multiply', 'screen']) {
    assert.equal(lookGroup({}, blend).values.blend, blend);
  }
  assert.deepEqual(visibilityGroup(true), { values: { visibility: 1 } });
  assert.deepEqual(visibilityGroup(false), { values: { visibility: 0 } });
  assert.deepEqual(visibilityGroup(false, { duration: 300, easing: 'easeOutQuad' }, T), { values: { visibility: 0 }, tween: { startedAt: T, duration: 300, easing: 'easeOutQuad' } });
  assert.deepEqual(visibilityGroup(true, { duration: 300 }, T).tween, { startedAt: T, duration: 300, easing: 'linear' });
  const [, , look, vis] = layerGroups('main', 1, { transform: { opacity: 0.6 }, blend: 'add', on: false }, {}, { sides: ['a'] });
  assert.deepEqual(look.value.values, { opacity: 0.6, blend: 'add' });
  assert.deepEqual(vis.value.values, { visibility: 0 });
});

test('transition: style, position, color as 0xRRGGBBAA; wipe-* only for wipe, push and slide', () => {
  assert.deepEqual(transitionGroup({ style: 'dip', position: 0.25, color: '#ff8000' }), {
    values: { 'transition-style': 'dip', 'transition-position': 0.25, 'transition-color': 0xff8000ff },
  });
  assert.equal(transitionGroup({ style: 'mix', position: 1, color: '#11223344' }).values['transition-color'], 0x11223344);
  assert.deepEqual(transitionGroup({ style: 'wipe', position: 0.5, wipe: { pattern: 7, softness: 0.2, border: 0.01, borderColor: '#FFFFFF', reverse: true } }).values, {
    'transition-style': 'wipe', 'transition-position': 0.5, 'transition-color': 0x000000ff,
    'wipe-pattern': 7, 'wipe-softness': 0.2, 'wipe-border': 0.01, 'wipe-border-color': 0xffffffff, 'transition-reverse': true,
  });
  for (const style of ['push', 'slide']) {
    assert.deepEqual(transitionGroup({ style }).values, {
      'transition-style': style, 'transition-position': 0, 'transition-color': 0x000000ff,
      'wipe-pattern': 1, 'wipe-softness': 0, 'wipe-border': 0, 'wipe-border-color': 0x000000ff, 'transition-reverse': false,
    });
  }
  for (const style of ['cut', 'mix', 'dip', 'sting']) assert.ok(!Object.keys(transitionGroup({ style, wipe: { pattern: 3 } }).values).some((k) => k.startsWith('wipe-')));
  assert.equal(colorToUint('#000000'), 0x000000ff);
  assert.equal(colorToUint('#ffffffff'), 0xffffffff);
  assert.equal(colorToUint('red'), 0x000000ff);
});

test('tween origins: startedAt is the write time the caller passes, and nothing else', () => {
  const times = { transform: T, on: T + 2000, transition: T + 3000 };
  const out = Object.fromEntries(layerGroups('main', 10, {
    transform: { x: 0.5, opacity: 0.5, tween: { duration: 500, easing: 'easeInOutSine' } },
    on: true,
    fade: { duration: 750, easing: 'easeInQuad' },
    transition: { style: 'mix', position: 1, duration: 1000, easing: 'easeOutInCubic', startedAt: 42 },
  }, times, { sides: ['a'] }).filter(({ key }) => !key.endsWith('.wipe') && !key.endsWith('.identity')).map(({ key, value }) => [key.split('.').pop(), value.tween]));
  assert.deepEqual(out, {
    transform: { startedAt: T, duration: 500, easing: 'easeInOutSine' },
    look: { startedAt: T, duration: 500, easing: 'easeInOutSine' }, // opacity tweens with its transform write
    visibility: { startedAt: T + 2000, duration: 750, easing: 'easeInQuad' },
    transition: { startedAt: T + 3000, duration: 1000, easing: 'easeOutInCubic' }, // not the state's own startedAt
  });
  // The tween is exactly { startedAt, duration, easing }: no `from`, nothing from the record.
  for (const tw of Object.values(out)) assert.deepEqual(Object.keys(tw).sort(), ['duration', 'easing', 'startedAt']);
  // No tween without a duration > 0 or without a write time: the values apply at once.
  assert.equal(transformGroup({ x: 1, tween: { duration: 0, easing: 'linear' } }, T).tween, undefined);
  assert.equal(transformGroup({ x: 1, tween: { duration: 500 } }, undefined).tween, undefined);
  assert.equal(transformGroup({ x: 1, tween: { duration: 500 } }, Number.NaN).tween, undefined);
  assert.equal(visibilityGroup(false, undefined, T).tween, undefined, 'no fade: a cut');
  assert.equal(transitionGroup({ style: 'mix', position: 0.4 }, T).tween, undefined, 'a mix (T-bar) write sets the position directly');
  // The same record written at another time only moves the origin.
  assert.deepEqual(transformGroup({ x: 1, tween: { duration: 500 } }, T + 5).values, transformGroup({ x: 1, tween: { duration: 500 } }, T).values);
  assert.equal(transformGroup({ x: 1, tween: { duration: 500 } }, T + 5).tween.startedAt, T + 5);
});

test('defaults (decision: a group is always complete): a layer with no keys writes the full frame, opacity 1, visible, a resting cut', () => {
  const out = Object.fromEntries(layerGroups('main', 1, {}, {}, { sides: ['a'] }).map(({ key, value }) => [key.split('.').pop(), value]));
  assert.deepEqual(out, {
    identity: { values: { layer: 1, side: 'a' } },
    transform: {
      values: {
        x: 0, y: 0, width: 1, height: 1, 'anchor-x': 0, 'anchor-y': 0, rotation: 0,
        'crop-left': 0, 'crop-top': 0, 'crop-right': 0, 'crop-bottom': 0,
      },
    },
    look: { values: { opacity: 1, blend: 'normal' } },
    visibility: { values: { visibility: 1 } },
    transition: { values: { 'transition-style': 'cut', 'transition-position': 0, 'transition-color': 0x000000ff } },
    wipe: {
      values: {
        u_pattern: 1, u_softness: 0, u_border: 0, u_border_color: 0x000000ff,
        u_start: 0, u_duration: 0, u_invert: 0, u_position: 1,
      },
    },
  });
  // A missing field is written as its default (never left out, so a reused pad cannot keep an old value).
  const partial = transformGroup({ x: 0.3, crop: { left: 0.2 } }).values;
  assert.equal(partial.x, 0.3);
  assert.equal(partial['crop-left'], 0.2);
  assert.equal(partial.y, 0);
  assert.equal(partial.width, 1);
  assert.equal(partial['crop-right'], 0);
  // A cleared key writes the same group as a layer that never had one.
  assert.deepEqual(layerGroups('main', 1, { transform: undefined }), layerGroups('main', 1, {}));
  // The group shape of every entry is { values } (+ tween only when there is one).
  for (const { value } of layerGroups('main', 1)) assert.deepEqual(Object.keys(value), ['values']);
});

test('transport: a media producer maps every field (layer keys, in/out → start/end, the caller\'s startedAt, duration)', () => {
  const producer = { type: 'media', file: 'media/clip.mp4' };
  const keys = { paused: false, position: 3, loop: true, speed: 1.5, in: 1, out: 8 };
  assert.deepEqual(layerTransport('main', 10, 'a', producer, keys, { startedAt: T, duration: 10 }), [{
    key: 'gst.producer.ly=main=10=a.transport',
    value: { file: 'media/clip.mp4', paused: false, position: 3, startedAt: T, speed: 1.5, loop: true, start: 1, end: 8, duration: 10 },
  }]);
  assert.equal(transportKey('aux', 2, 'b'), 'gst.producer.ly=aux=2=b.transport');
  // startedAt is only what the caller passes: 0 when unknown (the playhead then holds at `position`).
  assert.equal(transportRecord(producer, keys).startedAt, 0);
  assert.equal(transportRecord(producer, keys, { startedAt: T + 7 }).startedAt, T + 7);
  // Defaults: playing from 0, no loop, speed 1, no trim; no duration until the media's is known.
  assert.deepEqual(transportRecord(producer, {}, { startedAt: T }), { file: 'media/clip.mp4', paused: false, position: 0, startedAt: T, speed: 1, loop: false, start: 0, end: 0 });
  assert.ok(!('duration' in transportRecord(producer, {}, { duration: 0 })));
  // The engine's arithmetic (mediaElapsed, ported in transport.rs) reads the record as written: 1 s after the
  // origin at speed 1.5 from 3 s is 4.5 s, inside the in/out window [1, 8].
  const rec = transportRecord(producer, keys, { startedAt: T, duration: 10 });
  assert.equal(mediaElapsed(rec, T + 1000), 4.5);
  assert.equal(mediaElapsed({ ...rec, loop: false }, T + 60_000), 8, 'the out point is the limit');
  assert.equal(mediaElapsed(rec, T + 4000), 1 + ((3 + 6 - 1) % 7), 'a loop wraps to the in point');
});

test('transport: a transport producer takes file and transport from its live record; others have none', () => {
  const producer = { type: 'transport', live: 'media.main.live' };
  const live = { file: 'media/a.mp4', title: 'a.mp4', itemKind: 'video', blank: false, paused: false, position: 2, startedAt: T, start: 0.5, end: 9, loop: true, volume: 80, speed: 2, duration: 12, visible: true };
  const layerKeys = { paused: true, position: 99, loop: false, speed: 0.5, in: 4, out: 5 };
  assert.deepEqual(layerTransport('main', 10, 'b', producer, layerKeys, { startedAt: T + 999, duration: 30, live }), [{
    key: 'gst.producer.ly=main=10=b.transport',
    value: { file: 'media/a.mp4', paused: false, position: 2, startedAt: T, speed: 2, loop: true, start: 0.5, end: 9, duration: 12 },
  }]);
  // A blank record holds like a paused one, so the engine's playhead stays on the channel's.
  const blank = { ...live, blank: true };
  const rec = transportRecord(producer, {}, { live: blank });
  assert.equal(rec.paused, true);
  assert.equal(mediaElapsed(rec, T + 5000), mediaElapsed(blank, T + 5000));
  // The record's duration wins; the caller's is the fallback.
  assert.equal(transportRecord(producer, {}, { live: { ...live, duration: 0 }, duration: 30 }).duration, 30);
  // No record yet, or a producer without a clip: no transport key.
  assert.deepEqual(layerTransport('main', 10, 'a', producer, {}, {}), []);
  for (const p of [null, { type: 'color', color: '#000000' }, { type: 'page', url: 'x' }, { type: 'input', input: 'cam1' }, { type: 'route', channel: 'aux' }]) {
    assert.deepEqual(layerTransport('main', 10, 'a', p, { position: 1 }, { startedAt: T }), []);
  }
});

test('the transition sits on the picture pad: identity a, which is graph side `front` once a take has swapped the sides', () => {
  const state = { transition: { style: 'mix', position: 0.25, color: '#000000' } };
  const onA = layerGroups('main', 10, state, {}, { sides: ['a', 'b'] });
  assert.deepEqual(onA.filter((e) => e.key.endsWith('.transition')).map((e) => e.key), ['sink_20.transition']);
  const onB = layerGroups('main', 10, state, {}, { sides: ['a', 'b'], front: 'b' });
  assert.deepEqual(onB.filter((e) => e.key.endsWith('.transition')).map((e) => e.key), ['sink_21.transition']);
  assert.equal(onB.find((e) => e.key.endsWith('sink_21.transition')).value.values['transition-position'], 0.25);
  // The wipe shader groups are on both sides: the picture side the identity, the incoming one the wipe.
  assert.deepEqual(onA.filter((e) => e.key.startsWith('wipe_')).map((e) => e.key), ['wipe_10_a.wipe', 'wipe_10_b.wipe']);
  assert.deepEqual(onB.filter((e) => e.key.startsWith('wipe_')).map((e) => e.key), ['wipe_10_a.wipe', 'wipe_10_b.wipe']);
  // With a wipe style the back side's shader gets the pattern and the picture side's the identity.
  const wiping = { transition: { style: 'wipe', position: 0.5, duration: 300, wipe: { pattern: 7 } } };
  const wipeA = layerGroups('main', 10, wiping, {}, { sides: ['a', 'b'] });
  assert.equal(wipeA.find((e) => e.key.endsWith('wipe_10_a.wipe')).value.values.u_position, 1, 'front a: identity');
  assert.equal(wipeA.find((e) => e.key.endsWith('wipe_10_b.wipe')).value.values.u_pattern, 7, 'back b: the take');
  const wipeB = layerGroups('main', 10, wiping, {}, { sides: ['a', 'b'], front: 'b' });
  assert.equal(wipeB.find((e) => e.key.endsWith('wipe_10_b.wipe')).value.values.u_position, 1, 'front b: identity');
  assert.equal(wipeB.find((e) => e.key.endsWith('wipe_10_a.wipe')).value.values.u_pattern, 7, 'back a: the take');
});

test('wipe uniforms: SMPTE pattern, edge, border, colour, timing and reverse; the identity when not wiping', () => {
  assert.deepEqual(layerRuntime('main', 10, {}, {}, { sides: ['b'] }).elements.wipe_10_b, { wipe: wipeGroup(null) });
  assert.deepEqual(wipeGroup({ style: 'wipe', position: 0.5, duration: 500, wipe: { pattern: 21, softness: 0.2, border: 0.01, borderColor: '#FF8000', reverse: true } }, T), {
    values: {
      u_pattern: 21, u_softness: 0.2, u_border: 0.01, u_border_color: 0xff8000ff,
      u_start: T, u_duration: 500, u_invert: 1, u_position: 0.5,
    },
  });
  // A resting or non-wipe transition leaves the incoming picture fully revealed and still.
  for (const style of ['cut', 'mix', 'dip', 'push', 'slide']) {
    assert.deepEqual(wipeGroup({ style, position: 0.4, duration: 700, wipe: { pattern: 7 } }, T).values, {
      u_pattern: 1, u_softness: 0, u_border: 0, u_border_color: 0x000000ff,
      u_start: T, u_duration: 0, u_invert: 0, u_position: 1,
    });
  }
  // A missing write time is 0, never a stale tween origin.
  assert.equal(wipeGroup({ style: 'wipe', position: 0, duration: 300 }).values.u_start, 0);
});
