/**
 * The layer mapping of GSTREAMER.md §3 T22: layer keys → prop groups on the channel mixer's pads (layers.js) and
 * the clip transport → the engine's Transport record (transport.js). Pure functions, no hub.
 *
 *   node --test test/playout-layers.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mediaElapsed } from '../public/media-channel.js';
import {
  colorToUint,
  GROUPS,
  layerProps,
  levelsGroup,
  lookGroup,
  propKey,
  transformGroup,
  transitionGroup,
  visibilityGroup,
  wipeGroup,
  wipePropKey,
} from '../ext/playout/server/layers.js';
import { layerTransport, transportKey, transportRecord } from '../ext/playout/server/transport.js';

const T = 1764150000000.5; // a hub ms write time

/** The value names the T22 groups may write: the pad properties of GSTREAMER.md §2.4, the T34 names included. */
const ENGINE_PAD_PROPS = new Set([
  'x', 'y', 'width', 'height', 'anchor-x', 'anchor-y', 'rotation',
  'corner-tl-x', 'corner-tl-y', 'corner-tr-x', 'corner-tr-y', 'corner-br-x', 'corner-br-y', 'corner-bl-x', 'corner-bl-y', 'perspective',
  'crop-left', 'crop-top', 'crop-right', 'crop-bottom', 'clip-x', 'clip-y', 'clip-width', 'clip-height',
  'opacity', 'visibility', 'blend',
  'brightness', 'contrast', 'saturation', 'gamma', 'in-min', 'in-max', 'out-min', 'out-max',
  'transition-style', 'transition-position', 'transition-color', 'wipe-pattern', 'wipe-softness', 'wipe-border', 'wipe-border-color', 'transition-reverse',
]);

test('key shape: gst.graph.playout=ch=<c>.prop.mix.<pad>.<group>, pads sink_2n (a) and sink_2n+1 (b)', () => {
  assert.equal(propKey('main', 10, 'a', 'transform'), 'gst.graph.playout=ch=main.prop.mix.sink_20.transform');
  assert.equal(propKey('main', 10, 'b', 'look'), 'gst.graph.playout=ch=main.prop.mix.sink_21.look');
  assert.equal(propKey('aux', '3', 'a', 'transition'), 'gst.graph.playout=ch=aux.prop.mix.sink_6.transition');
  const keys = layerProps('main', 10).map((e) => e.key);
  assert.deepEqual(keys, [
    'gst.graph.playout=ch=main.prop.wipe_10_a.wipe',
    'gst.graph.playout=ch=main.prop.wipe_10_b.wipe',
    'gst.graph.playout=ch=main.prop.mix.sink_20.transform',
    'gst.graph.playout=ch=main.prop.mix.sink_20.look',
    'gst.graph.playout=ch=main.prop.mix.sink_20.levels',
    'gst.graph.playout=ch=main.prop.mix.sink_20.visibility',
    'gst.graph.playout=ch=main.prop.mix.sink_20.transition',
    'gst.graph.playout=ch=main.prop.mix.sink_21.transform',
    'gst.graph.playout=ch=main.prop.mix.sink_21.look',
    'gst.graph.playout=ch=main.prop.mix.sink_21.levels',
    'gst.graph.playout=ch=main.prop.mix.sink_21.visibility',
  ]);
  assert.deepEqual([...new Set(keys.map((k) => k.split('.').pop()))].sort(), [...GROUPS, 'wipe'].sort());
  // Only the a pad carries the transition (§2.4), the b side carries the wipe uniforms, and `sides` narrows the pads.
  assert.deepEqual(layerProps('main', 2, {}, {}, { sides: ['b'] }).map((e) => e.key.split('.').slice(-2).join('.')), ['wipe_2_b.wipe', 'sink_5.transform', 'sink_5.look', 'sink_5.levels', 'sink_5.visibility']);
});

test('every property is a §2.4 engine name and belongs to exactly one group', () => {
  const full = layerProps('main', 1, {
    transform: { x: 0.1, y: 0.2, width: 0.5, height: 0.5, anchorX: 0.5, anchorY: 0.5, rotation: 45, perspective: { tl: [0, 0], tr: [1, 0], br: [1, 1], bl: [0, 1] }, crop: { left: 0.1, top: 0, right: 0, bottom: 0 }, clip: { x: 0, y: 0, width: 1, height: 1 }, opacity: 0.5 },
    blend: 'screen',
    levels: { brightness: 1, contrast: 1, saturation: 1, gamma: 1, inMin: 0, inMax: 1, outMin: 0, outMax: 1 },
    on: true,
    transition: { style: 'wipe', position: 0.5, color: '#ff0000', wipe: { pattern: 2 } },
  }, {}, { sides: ['a'] });
  const owner = new Map();
  for (const { key, value } of full) {
    const group = key.split('.').pop();
    if (group === 'wipe') continue; // the shader's uniforms, not a pad property (§2.4 ST06)
    for (const prop of Object.keys(value.values)) {
      assert.ok(ENGINE_PAD_PROPS.has(prop), `${prop} is a §2.4 pad property`);
      assert.ok(!owner.has(prop), `${prop} is in ${owner.get(prop)} and ${group}`);
      owner.set(prop, group);
    }
  }
  assert.equal(owner.size, ENGINE_PAD_PROPS.size, `every pad property is mapped: missing ${[...ENGINE_PAD_PROPS].filter((p) => !owner.has(p))}`);
});

test('transform: every field → its engine name (normalized, degrees, crop fractions, corner pin, clip)', () => {
  const g = transformGroup({
    x: 0.25, y: -0.1, width: 0.5, height: 0.4, anchorX: 0.5, anchorY: 1, rotation: -30,
    perspective: { tl: [0.1, 0.2], tr: [0.9, 0.05], br: [0.95, 0.85], bl: [0.02, 0.99] },
    crop: { left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 },
    clip: { x: 0.05, y: 0.06, width: 0.7, height: 0.8 },
    opacity: 0.3,
  });
  assert.deepEqual(g, {
    values: {
      x: 0.25, y: -0.1, width: 0.5, height: 0.4, 'anchor-x': 0.5, 'anchor-y': 1, rotation: -30,
      'crop-left': 0.1, 'crop-top': 0.2, 'crop-right': 0.3, 'crop-bottom': 0.4,
      perspective: true,
      'corner-tl-x': 0.1, 'corner-tl-y': 0.2, 'corner-tr-x': 0.9, 'corner-tr-y': 0.05,
      'corner-br-x': 0.95, 'corner-br-y': 0.85, 'corner-bl-x': 0.02, 'corner-bl-y': 0.99,
      'clip-x': 0.05, 'clip-y': 0.06, 'clip-width': 0.7, 'clip-height': 0.8,
    },
  });
  assert.ok(!('opacity' in g.values), 'opacity is in look, not transform');
  // Without a corner pin: perspective off, no corner values; without a clip: a clip of width 0 (no clip).
  const flat = transformGroup({ x: 0, y: 0, width: 1, height: 1, anchorX: 0, anchorY: 0, rotation: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 }, opacity: 1 });
  assert.equal(flat.values.perspective, false);
  assert.ok(!Object.keys(flat.values).some((k) => k.startsWith('corner-')));
  assert.deepEqual([flat.values['clip-x'], flat.values['clip-y'], flat.values['clip-width'], flat.values['clip-height']], [0, 0, 0, 0]);
});

test('look: opacity (from transform) and blend; visibility is its own group from on/fade', () => {
  assert.deepEqual(lookGroup({ opacity: 0.4 }, 'multiply'), { values: { opacity: 0.4, blend: 'multiply' } });
  for (const blend of ['normal', 'add', 'subtract', 'multiply', 'screen', 'overlay', 'softLight', 'luminosity']) {
    assert.equal(lookGroup({}, blend).values.blend, blend);
  }
  assert.deepEqual(visibilityGroup(true), { values: { visibility: 1 } });
  assert.deepEqual(visibilityGroup(false), { values: { visibility: 0 } });
  assert.deepEqual(visibilityGroup(false, { duration: 300, easing: 'easeOutQuad' }, T), { values: { visibility: 0 }, tween: { startedAt: T, duration: 300, easing: 'easeOutQuad' } });
  assert.deepEqual(visibilityGroup(true, { duration: 300 }, T).tween, { startedAt: T, duration: 300, easing: 'linear' });
  const [, , look, , vis] = layerProps('main', 1, { transform: { opacity: 0.6 }, blend: 'add', on: false }, {}, { sides: ['a'] });
  assert.deepEqual(look.value.values, { opacity: 0.6, blend: 'add' });
  assert.deepEqual(vis.value.values, { visibility: 0 });
});

test('levels: every field → in-min/in-max/out-min/out-max and the rest by name', () => {
  assert.deepEqual(levelsGroup({ brightness: 1.2, contrast: 0.8, saturation: 0, gamma: 2.2, inMin: 0.1, inMax: 0.9, outMin: 0.05, outMax: 0.95 }), {
    values: { brightness: 1.2, contrast: 0.8, saturation: 0, gamma: 2.2, 'in-min': 0.1, 'in-max': 0.9, 'out-min': 0.05, 'out-max': 0.95 },
  });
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
  const times = { transform: T, levels: T + 1000, on: T + 2000, transition: T + 3000 };
  const out = Object.fromEntries(layerProps('main', 10, {
    transform: { x: 0.5, opacity: 0.5, tween: { duration: 500, easing: 'easeInOutSine' } },
    levels: { brightness: 2, tween: { duration: 250, easing: 'easeOutBack' } },
    on: true,
    fade: { duration: 750, easing: 'easeInQuad' },
    transition: { style: 'mix', position: 1, duration: 1000, easing: 'easeOutInCubic', startedAt: 42 },
  }, times, { sides: ['a'] }).filter(({ key }) => !key.endsWith('.wipe')).map(({ key, value }) => [key.split('.').pop(), value.tween]));
  assert.deepEqual(out, {
    transform: { startedAt: T, duration: 500, easing: 'easeInOutSine' },
    look: { startedAt: T, duration: 500, easing: 'easeInOutSine' }, // opacity tweens with its transform write
    levels: { startedAt: T + 1000, duration: 250, easing: 'easeOutBack' },
    visibility: { startedAt: T + 2000, duration: 750, easing: 'easeInQuad' },
    transition: { startedAt: T + 3000, duration: 1000, easing: 'easeOutInCubic' }, // not the state's own startedAt
  });
  // The tween is exactly { startedAt, duration, easing }: no `from`, nothing from the record.
  for (const tw of Object.values(out)) assert.deepEqual(Object.keys(tw).sort(), ['duration', 'easing', 'startedAt']);
  // No tween without a duration > 0 or without a write time: the values apply at once.
  assert.equal(transformGroup({ x: 1, tween: { duration: 0, easing: 'linear' } }, T).tween, undefined);
  assert.equal(transformGroup({ x: 1, tween: { duration: 500 } }, undefined).tween, undefined);
  assert.equal(transformGroup({ x: 1, tween: { duration: 500 } }, Number.NaN).tween, undefined);
  assert.equal(levelsGroup({ brightness: 1 }, T).tween, undefined, 'a record without a tween applies now');
  assert.equal(visibilityGroup(false, undefined, T).tween, undefined, 'no fade: a cut');
  assert.equal(transitionGroup({ style: 'mix', position: 0.4 }, T).tween, undefined, 'a mix (T-bar) write sets the position directly');
  // The same record written at another time only moves the origin.
  assert.deepEqual(transformGroup({ x: 1, tween: { duration: 500 } }, T + 5).values, transformGroup({ x: 1, tween: { duration: 500 } }, T).values);
  assert.equal(transformGroup({ x: 1, tween: { duration: 500 } }, T + 5).tween.startedAt, T + 5);
});

test('defaults (decision: a group is always complete): a layer with no keys writes the full frame, opacity 1, neutral levels, visible, a resting cut', () => {
  const out = Object.fromEntries(layerProps('main', 1, {}, {}, { sides: ['a'] }).map(({ key, value }) => [key.split('.').pop(), value]));
  assert.deepEqual(out, {
    transform: {
      values: {
        x: 0, y: 0, width: 1, height: 1, 'anchor-x': 0, 'anchor-y': 0, rotation: 0,
        'crop-left': 0, 'crop-top': 0, 'crop-right': 0, 'crop-bottom': 0,
        perspective: false, 'clip-x': 0, 'clip-y': 0, 'clip-width': 0, 'clip-height': 0,
      },
    },
    look: { values: { opacity: 1, blend: 'normal' } },
    levels: { values: { brightness: 1, contrast: 1, saturation: 1, gamma: 1, 'in-min': 0, 'in-max': 1, 'out-min': 0, 'out-max': 1 } },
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
  assert.deepEqual(layerProps('main', 1, { transform: undefined, levels: null }), layerProps('main', 1, {}));
  // The group shape of every entry is a PropGroup: { values } (+ tween only when there is one).
  for (const { value } of layerProps('main', 1)) assert.deepEqual(Object.keys(value), ['values']);
});

test('transport: a media producer maps every field (layer keys, in/out → start/end, the caller\'s startedAt, duration)', () => {
  const producer = { type: 'media', file: 'media/clip.mp4' };
  const keys = { paused: false, position: 3, loop: true, speed: 1.5, in: 1, out: 8 };
  assert.deepEqual(layerTransport('main', 10, 'a', producer, keys, { startedAt: T, duration: 10 }), [{
    key: 'gst.graph.playout=ly=main=10=a.transport',
    value: { file: 'media/clip.mp4', paused: false, position: 3, startedAt: T, speed: 1.5, loop: true, start: 1, end: 8, duration: 10 },
  }]);
  assert.equal(transportKey('aux', 2, 'b'), 'gst.graph.playout=ly=aux=2=b.transport');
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
    key: 'gst.graph.playout=ly=main=10=b.transport',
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
  const onA = layerProps('main', 10, state, {}, { sides: ['a', 'b'] });
  assert.deepEqual(onA.filter((e) => e.key.endsWith('.transition')).map((e) => e.key), ['gst.graph.playout=ch=main.prop.mix.sink_20.transition']);
  const onB = layerProps('main', 10, state, {}, { sides: ['a', 'b'], front: 'b' });
  assert.deepEqual(onB.filter((e) => e.key.endsWith('.transition')).map((e) => e.key), ['gst.graph.playout=ch=main.prop.mix.sink_21.transition']);
  assert.equal(onB.find((e) => e.key.endsWith('sink_21.transition')).value.values['transition-position'], 0.25);
  // The wipe shader groups are on both sides: the picture side the identity, the incoming one the wipe.
  assert.deepEqual(onA.filter((e) => e.key.includes('.wipe_')).map((e) => e.key), ['gst.graph.playout=ch=main.prop.wipe_10_a.wipe', 'gst.graph.playout=ch=main.prop.wipe_10_b.wipe']);
  assert.deepEqual(onB.filter((e) => e.key.includes('.wipe_')).map((e) => e.key), ['gst.graph.playout=ch=main.prop.wipe_10_a.wipe', 'gst.graph.playout=ch=main.prop.wipe_10_b.wipe']);
  // With a wipe style the back side's shader gets the pattern and the picture side's the identity.
  const wiping = { transition: { style: 'wipe', position: 0.5, duration: 300, wipe: { pattern: 7 } } };
  const wipeA = layerProps('main', 10, wiping, {}, { sides: ['a', 'b'] });
  assert.equal(wipeA.find((e) => e.key.endsWith('wipe_10_a.wipe')).value.values.u_position, 1, 'front a: identity');
  assert.equal(wipeA.find((e) => e.key.endsWith('wipe_10_b.wipe')).value.values.u_pattern, 7, 'back b: the take');
  const wipeB = layerProps('main', 10, wiping, {}, { sides: ['a', 'b'], front: 'b' });
  assert.equal(wipeB.find((e) => e.key.endsWith('wipe_10_b.wipe')).value.values.u_position, 1, 'front b: identity');
  assert.equal(wipeB.find((e) => e.key.endsWith('wipe_10_a.wipe')).value.values.u_pattern, 7, 'back a: the take');
});

test('wipe uniforms: SMPTE pattern, edge, border, colour, timing and reverse; the identity when not wiping', () => {
  assert.equal(wipePropKey('main', 10, 'b'), 'gst.graph.playout=ch=main.prop.wipe_10_b.wipe');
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
