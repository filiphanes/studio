/**
 * The audio contract of playout (ext/playout/audio.js): the dB floor and the meter byte
 * scale, the meter frame, the neutral records against the manifest's defaults and schemas, the loudness stream's
 * shape, and the dB → element-property mapping.
 *
 *   node --test ext/playout/test/playout-audio.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { defaultsFor, validate } from '../../../public/schema-registry.js';
import {
  byteToDb,
  clampDb,
  compElementProps,
  dbByte,
  dbToFader,
  dbToLinear,
  DB_CEIL,
  DB_FLOOR,
  eqElementProps,
  EQ_BANDS,
  EQ_TYPES,
  faderToDb,
  formatDb,
  gateElementProps,
  linearToDb,
  MASTER_PRESETS,
  masterProcessorElementProps,
  METER_FLOOR_DB,
  neutralComp,
  neutralEq,
  neutralGate,
  neutralMasterProcessor,
  parseMeterFrame,
} from '../audio.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const root = { $defs: manifest.$defs };
const GATE = manifest.properties['playout/*/layer/*/gate'];
const COMP = manifest.properties['playout/*/layer/*/comp'];
const EQ = manifest.properties['playout/*/layer/*/eq'];
const MASTER = manifest.properties['playout/*/masterProcessor'];

/** The static curve of a downward compressor in dB: above the threshold, the overshoot is divided by the ratio. */
const compCurve = (inDb, comp) => (inDb <= comp.threshold ? inDb : comp.threshold + (inDb - comp.threshold) / comp.ratio);

/** The rule names a value breaks against a schema. */
const rules = (value, schema) => validate(value, schema, root).map((e) => e.rule);

test('dB and linear convert both ways; silence is 0 going down and -Infinity coming up', () => {
  assert.equal(dbToLinear(0), 1);
  assert.ok(Math.abs(dbToLinear(20) - 10) < 1e-12);
  assert.ok(Math.abs(dbToLinear(-6.020599913279624) - 0.5) < 1e-12);
  for (const db of [-60, -18, -6, 0, 3, 12]) assert.ok(Math.abs(linearToDb(dbToLinear(db)) - db) < 1e-9, `${db} dB`);
  for (const lin of [0.001, 0.25, 1, 4]) assert.ok(Math.abs(dbToLinear(linearToDb(lin)) - lin) < 1e-12, `${lin}`);
  assert.equal(dbToLinear(-Infinity), 0);
  assert.equal(dbToLinear(DB_FLOOR), 0);
  assert.equal(dbToLinear(NaN), 0);
  assert.ok(dbToLinear(DB_FLOOR + 0.5) > 0);
  assert.equal(linearToDb(0), -Infinity);
  assert.equal(linearToDb(-1), -Infinity);
  assert.equal(linearToDb(NaN), -Infinity);
  assert.equal(linearToDb(1), 0);
  assert.equal(linearToDb(dbToLinear(-Infinity)), -Infinity);
});

test('clampDb keeps every value finite, so it survives JSON', () => {
  assert.equal(JSON.stringify(-Infinity), 'null'); // why the floor exists: JSON cannot carry -Infinity
  assert.equal(clampDb(-Infinity), DB_FLOOR);
  assert.equal(clampDb(NaN), DB_FLOOR);
  assert.equal(clampDb(-500), DB_FLOOR);
  assert.equal(clampDb(DB_FLOOR), DB_FLOOR);
  assert.equal(clampDb(-12.5), -12.5);
  assert.equal(clampDb(+Infinity), DB_CEIL);
  assert.equal(clampDb(30), DB_CEIL);
  assert.equal(clampDb(-40, -60, 0), -40);
  assert.equal(clampDb(5, -60, 0), 0);
  assert.equal(clampDb(-70, -60, 0), -60);
  assert.equal(JSON.parse(JSON.stringify({ db: clampDb(linearToDb(0)) })).db, DB_FLOOR); // silence survives JSON
});

test('a meter byte follows the meter scale: 0 at -60 dBFS, 255 at 0 dBFS, rounded, silence 0', () => {
  assert.equal(METER_FLOOR_DB, -60);
  assert.equal(dbByte(0), 255);
  assert.equal(dbByte(-60), 0);
  assert.equal(dbByte(-30), 128); // 127.5 rounds up, as the engine's round() does
  assert.equal(dbByte(-12), 204);
  assert.equal(dbByte(6), 255); // over full scale clamps
  assert.equal(dbByte(+Infinity), 255);
  assert.equal(dbByte(-Infinity), 0); // a -∞ volume reads as byte 0
  assert.equal(dbByte(DB_FLOOR), 0);
  assert.equal(dbByte(NaN), 0);
  assert.equal(dbByte(undefined), 0);
  let last = -1;
  for (let db = -80; db <= 10; db += 0.25) {
    const b = dbByte(db);
    assert.ok(b >= last, `not monotonic at ${db} dB`);
    last = b;
  }
});

test('every meter byte survives a trip through dB and back', () => {
  for (let b = 0; b <= 255; b++) assert.equal(dbByte(byteToDb(b)), b, `byte ${b}`);
  assert.equal(byteToDb(0), -Infinity);
  assert.equal(byteToDb(255), 0);
});

test('a meter frame is four bytes per element, layers first and the master last', () => {
  // Element 0: peaks at 0 dBFS and RMS at byte 128. Element 1: silent. Element 2 (the master): -12 dBFS peaks.
  const frame = Uint8Array.of(255, 255, 128, 128, 0, 0, 0, 0, dbByte(-12), dbByte(-12), 0, 255);
  const readings = parseMeterFrame(frame, 3);
  assert.equal(readings.length, 3);
  assert.equal(readings[0].peakL, 0);
  assert.equal(readings[0].peakR, 0);
  assert.ok(Math.abs(readings[0].rmsL - ((60 * 128) / 255 - 60)) < 1e-12);
  assert.deepEqual(readings[1], { peakL: -Infinity, peakR: -Infinity, rmsL: -Infinity, rmsR: -Infinity });
  assert.ok(Math.abs(readings[2].peakL + 12) < 1e-9);
  assert.equal(readings[2].rmsL, -Infinity);
  assert.equal(readings[2].rmsR, 0);
  assert.equal(parseMeterFrame(frame, 2), null); // a frame of another element count
  assert.equal(parseMeterFrame(frame.subarray(0, 11)), null); // a torn frame
  assert.equal(parseMeterFrame(new Uint8Array(0)), null);
  assert.equal(parseMeterFrame(null), null);
  assert.equal(parseMeterFrame(frame.buffer, 3).length, 3); // an ArrayBuffer parses too
  assert.equal(parseMeterFrame(Buffer.from(frame)).length, 3);
  assert.equal(parseMeterFrame([255, 255, 255, 255]).length, 1);
});

test('a silent level is byte 0 and reads back as -Infinity', () => {
  const frame = Uint8Array.of(dbByte(-Infinity), dbByte(-Infinity), dbByte(-Infinity), dbByte(-Infinity));
  assert.deepEqual([...frame], [0, 0, 0, 0]);
  assert.deepEqual(parseMeterFrame(frame), [{ peakL: -Infinity, peakR: -Infinity, rmsL: -Infinity, rmsR: -Infinity }]);
});

test('neutral records are disabled and change no sound even when enabled', () => {
  const gate = neutralGate();
  assert.equal(gate.enabled, false);
  assert.equal(gate.reduction, 0); // a closed gate attenuates by nothing
  assert.equal(gate.ratio, 1);
  const comp = neutralComp();
  assert.equal(comp.enabled, false);
  for (let db = -120; db <= 6; db += 3) assert.equal(compCurve(db, comp), db, `${db} dB`); // ratio 1 is the identity
  assert.equal(comp.makeupGain, 0);
  const eq = neutralEq();
  assert.equal(eq.enabled, false);
  assert.equal(eq.bands.length, EQ_BANDS);
  for (const band of eq.bands) assert.deepEqual([band.type, band.gain], ['off', 0]);
  const master = neutralMasterProcessor();
  assert.equal(master.enabled, false);
  assert.equal(dbToLinear(master.inputGain), 1); // 0 dB is unity
});

test('neutral records are fresh objects, so an edit never reaches the next default', () => {
  neutralEq().bands[0].gain = 9;
  neutralGate().ratio = 9;
  assert.equal(neutralEq().bands[0].gain, 0);
  assert.equal(neutralGate().ratio, 1);
});

test('the neutral records are the manifest defaults, and the manifest schemas accept them', () => {
  assert.deepEqual(defaultsFor(GATE, root), neutralGate());
  assert.deepEqual(defaultsFor(COMP, root), neutralComp());
  assert.deepEqual(defaultsFor(EQ, root), neutralEq());
  assert.deepEqual(defaultsFor(MASTER, root), neutralMasterProcessor());
  for (const [value, schema] of [
    [neutralGate(), GATE],
    [neutralComp(), COMP],
    [neutralEq(), EQ],
    [neutralMasterProcessor(), MASTER],
  ]) {
    assert.deepEqual(validate(value, schema, root), []);
  }
});

test('the helpers take the manifest enums, and DB_CEIL is the largest gain the schemas allow', () => {
  assert.deepEqual([...EQ_TYPES], EQ.properties.bands.items.properties.type.enum);
  assert.deepEqual([...MASTER_PRESETS], MASTER.properties.preset.enum);
  assert.deepEqual(GATE.properties.mode.enum, ['gate', 'expander']);
  assert.equal(EQ.properties.bands.minItems, EQ_BANDS);
  assert.equal(EQ.properties.bands.maxItems, EQ_BANDS);
  assert.equal(DB_CEIL, Math.max(COMP.properties.makeupGain.maximum, EQ.properties.bands.items.properties.gain.maximum, MASTER.properties.inputGain.maximum));
});

test('the schemas refuse the values the helpers cannot take', () => {
  assert.deepEqual(rules({ ...neutralGate(), openThreshold: 5 }, GATE), ['maximum']);
  assert.deepEqual(rules({ ...neutralGate(), mode: 'duck' }, GATE), ['enum']);
  assert.deepEqual(rules({ ...neutralGate(), ratio: 0.5 }, GATE), ['minimum']);
  assert.ok(rules({ enabled: true }, GATE).includes('required'));
  assert.deepEqual(rules({ ...neutralComp(), threshold: 3 }, COMP), ['maximum']);
  assert.deepEqual(rules({ ...neutralMasterProcessor(), preset: 'loud' }, MASTER), ['enum']);
  const eq = neutralEq();
  assert.deepEqual(rules({ ...eq, bands: eq.bands.slice(0, 3) }, EQ), ['minItems']);
  assert.deepEqual(rules({ ...eq, bands: [...eq.bands, eq.bands[0]] }, EQ), ['maxItems']);
  assert.deepEqual(rules({ ...eq, bands: [{ ...eq.bands[0], type: 'bell' }, ...eq.bands.slice(1)] }, EQ), ['enum']);
});

test('the loudness stream is a bus key; its data takes the loudness shape, with -200 as silence', () => {
  const event = manifest.events.loudness;
  assert.equal(event.key, 'playout/*/@loudness');
  const sample = {
    momentary: -23.1,
    shortTerm: -23.0,
    integrated: -23.2,
    range: 4.1,
    truePeak: -1.2,
    samplePeak: -1.0,
    rms: [-20.1, -20.2],
    correlation: 0.98,
    channels: 2,
    time: 1730000000000,
  };
  assert.deepEqual(validate(sample, event.data, root), []);
  const silent = { ...sample, momentary: -200, shortTerm: -200, integrated: -200, truePeak: -200, samplePeak: -200, rms: [-200, -200] };
  assert.deepEqual(validate(silent, event.data, root), []);
  assert.ok(rules({ ...sample, time: 1.5 }, event.data).includes('type')); // time is an integer
  assert.ok(rules({ ...sample, correlation: 1.5 }, event.data).includes('maximum'));
  assert.ok(rules({ ...sample, rms: [] }, event.data).includes('minItems'));
});

test('the compressor takes its threshold and makeup gain as linear values converted from dB', () => {
  const props = compElementProps({ ...neutralComp(), enabled: true, threshold: -18, ratio: 4, makeupGain: 6 });
  assert.equal(props.enabled, true);
  assert.equal(props.ratio, 4);
  assert.ok(Math.abs(props.threshold - 10 ** (-18 / 20)) < 1e-12);
  assert.ok(Math.abs(props['makeup-gain'] - 10 ** (6 / 20)) < 1e-12);
  assert.notEqual(props.threshold, -18); // never the dB value itself
  assert.equal(compElementProps(neutralComp()).threshold, 1); // 0 dB is unity
  assert.equal(compElementProps(neutralComp())['makeup-gain'], 1);
  assert.equal(compElementProps(neutralComp()).knee, 1); // 0 dB knee = hard knee (linear factor 1)
  assert.ok(Math.abs(compElementProps({ ...neutralComp(), knee: 12 }).knee - 0.501187) < 1e-5); // 12 dB width
  // A -12 dBFS tone is 6 dB over a -18 dBFS threshold: at ratio 4 it loses 6 × (1 − 1/4) = 4.5 dB.
  const thresholdDb = linearToDb(props.threshold);
  assert.ok(Math.abs(thresholdDb + 18) < 1e-9);
  assert.ok(Math.abs(-12 - compCurve(-12, { threshold: thresholdDb, ratio: 4 }) - 4.5) < 1e-9);
});

test('the gate, EQ and master processor keep their dB values, and a disabled band is off', () => {
  assert.deepEqual(gateElementProps({ ...neutralGate(), enabled: true, mode: 'expander', openThreshold: -35, closeThreshold: -45, ratio: 2 }), {
    enabled: true,
    mode: 'expander',
    'open-threshold': -35,
    'close-threshold': -45,
    attack: 5,
    hold: 50,
    release: 150,
    reduction: 0,
    ratio: 2,
  });
  const eq = neutralEq();
  eq.enabled = true;
  eq.bands[1] = { enabled: true, type: 'peaking', frequency: 1000, gain: 3, q: 2 };
  eq.bands[2] = { enabled: false, type: 'notch', frequency: 2000, gain: -6, q: 4 };
  const props = eqElementProps(eq);
  assert.equal(props['num-bands'], 4);
  assert.equal(props.enabled, true);
  assert.deepEqual([0, 1, 2, 3].map((i) => props[`band${i}-type`]), [0, 7, 0, 0]); // ints; disabled or off reads 0
  assert.equal(props['band1-frequency'], 1000);
  assert.equal(props['band1-gain'], 3); // dB passes through
  assert.equal(props['band1-q'], 2);
  assert.throws(() => eqElementProps({ ...eq, bands: eq.bands.slice(1) }), RangeError);
  assert.deepEqual(masterProcessorElementProps({ enabled: true, preset: 'ebu-r128', inputGain: -3 }), {
    enabled: true,
    preset: 'ebu-r128',
    'input-gain': -3,
    'latency-mode': 'standard',
    'num-bands': 4,
  });
});

test('the volume fader: silence at the bottom, 0 dB at 60/72, +12 dB at the top', () => {
  assert.equal(dbToFader(0), 60 / 72);
  assert.equal(dbToFader(12), 1);
  assert.equal(dbToFader(24), 1);
  for (const silent of [-60, DB_FLOOR, -Infinity, NaN, undefined]) assert.equal(dbToFader(silent), 0);
  assert.equal(faderToDb(0), DB_FLOOR);
  assert.equal(faderToDb(1), 12);
  assert.equal(faderToDb(2), 12);
  for (const db of [-59.9, -20, -0.1, 0, 3.5, 12]) assert.equal(faderToDb(dbToFader(db)), db);
  assert.deepEqual([3, 0, -20, DB_FLOOR, NaN].map(formatDb), ['+3.0 dB', '0.0 dB', '-20.0 dB', '−∞', '−∞']);
});
