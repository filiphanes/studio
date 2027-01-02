/**
 * Shader inputs: an ISF file as a fragment shader for GStreamer's `glshader`, its parameters as uniforms and as a form, and the
 * files behind them.
 *
 *   node test/run.mjs ext/playout/test/playout-shader.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isfFragment, isfSchema, isfUniforms, isfVertex, parseIsf } from '../isf.js';
import { createShaders, FIRST_SHADER, includedShaders } from '../server/shaders.js';
import { createDerive, desiredKeys } from '../server/derive.js';
import { inputRecordProblem } from '../server/templates.js';

const isf = (meta, code = 'void main() { gl_FragColor = vec4(1.0); }') => `/*${JSON.stringify(meta)}*/\n${code}\n`;
const INPUTS = [
  { NAME: 'speed', LABEL: 'Speed', TYPE: 'float', MIN: 0, MAX: 2, DEFAULT: 0.5 },
  { NAME: 'on', TYPE: 'bool', DEFAULT: true },
  { NAME: 'mode', TYPE: 'long', VALUES: [0, 2], LABELS: ['Calm', 'Wild'], DEFAULT: 2 },
  { NAME: 'tint', TYPE: 'color', DEFAULT: [1, 0.5, 0, 1] },
  { NAME: 'center', TYPE: 'point2D', MIN: [0, 0], MAX: [1, 1], DEFAULT: [0.5, 0.25] },
  { NAME: 'flash', TYPE: 'event' },
];

test('shader: the parameters become uniforms: what the record has, when it fits, else what the shader declares', () => {
  const shader = parseIsf(isf({ INPUTS }));
  const own = isfUniforms(shader);
  assert.deepEqual(own, {
    isf_p_speed: 0.5, isf_p_on: 1, isf_p_mode: 2, isf_p_tint_0: 1, isf_p_tint_1: 128 / 255, isf_p_tint_2: 0, isf_p_tint_3: 1,
    isf_p_center_0: 0.5, isf_p_center_1: 0.25, isf_p_flash: 0,
  });
  const set = isfUniforms(shader, { speed: 9, on: false, mode: 1, tint: '#00ff0080', center: { x: 1 }, flash: true, gone: 3 });
  assert.equal(set.isf_p_speed, 2, 'kept within its range');
  assert.equal(set.isf_p_on, 0);
  assert.equal(set.isf_p_mode, 2, 'not one of its values');
  assert.deepEqual([set.isf_p_tint_0, set.isf_p_tint_1, set.isf_p_tint_3], [0, 1, 128 / 255]);
  assert.deepEqual([set.isf_p_center_0, set.isf_p_center_1], [1, 0.25]);
  assert.equal(set.isf_p_flash, 0, 'an event is never on');
  assert.ok(!('isf_p_gone' in set));
  assert.deepEqual(isfUniforms(shader, { tint: 'red', speed: '1' }), own, 'values of another type');
});

test('shader: the form has a control for each parameter that an operator can set', () => {
  const { properties } = isfSchema(parseIsf(isf({ INPUTS })));
  assert.deepEqual(Object.keys(properties), ['speed', 'on', 'mode', 'tint', 'center']);
  assert.deepEqual(properties.speed, { title: 'Speed', type: 'number', minimum: 0, maximum: 2, default: 0.5 });
  assert.deepEqual(properties.mode.gddOptions.labels, { 0: 'Calm', 2: 'Wild' });
  assert.equal(properties.tint.default, '#ff8000ff');
  assert.ok(new RegExp(properties.tint.pattern).test('#FF8000'));
  assert.equal(properties.center.properties.y.default, 0.25);
});

test('shader: a file that cannot work says why', () => {
  const problem = (text) => {
    try {
      parseIsf(text);
    } catch (err) {
      return err.message;
    }
    return null;
  };
  assert.equal(problem(isf({})), null);
  assert.equal(problem(isf({ PASSES: [{}] })), null, 'one plain pass');
  assert.equal(problem('/*{ "INPUTS": [ { "NAME": "a", "TYPE": "float" }, ] }*/ void main() {}'), null, 'a comma behind the last item');
  assert.match(problem('void main() {}'), /not an ISF shader/);
  assert.match(problem('/* Copyright */ void main() {}'), /not an ISF shader/);
  assert.match(problem('/*{ "INPUTS": [ }*/ void main() {}'), /JSON .* is broken/);
  assert.match(problem(isf({ INPUTS: [{ NAME: 'inputImage', TYPE: 'image' }] })), /needs an image \("inputImage"\)/);
  assert.match(problem(isf({ INPUTS: [{ NAME: 'fft', TYPE: 'audioFFT' }] })), /needs sound/);
  assert.match(problem(isf({ PASSES: [{ TARGET: 'last', PERSISTENT: true }, {}] })), /several passes/);
  assert.match(problem(isf({ IMPORTED: { noise: { PATH: 'noise.png' } } })), /imports pictures/);
  assert.match(problem(isf({ INPUTS: [{ NAME: 'a; discard', TYPE: 'float' }] })), /not a usable parameter name/);
  assert.match(problem(isf({}, 'float x;')), /no main/);
});

test('shader: the fragment wraps the main of the file, and its lines keep their numbers', () => {
  const shader = parseIsf('/*{\n"INPUTS": []\n}*/\nvoid main(void) {\n  gl_FragColor = vec4(gl_FragCoord.xy / RENDERSIZE, TIME, 1.0);\n}\n');
  const text = isfFragment(shader, { width: 1280, height: 720 });
  assert.match(text, /^#version 150\n/);
  assert.match(text, /const vec2 RENDERSIZE = vec2\(1280\.0, 720\.0\);/);
  const lines = text.split('\n');
  assert.equal(lines[lines.indexOf('#line 0') + 5], '  isf_FragColor = vec4(isf_FragCoord.xy / RENDERSIZE, TIME, 1.0);', 'the fifth line of the file');
  assert.match(text, /void isf_main\(\)/);
  assert.match(isfFragment(shader, { width: 16, height: 16, es: true }), /^#version 100\nprecision highp float;/);
  assert.equal(isfVertex({ es: true }), null);
  assert.match(isfVertex(), /^#version 150\n/);
});

test('shader: every included shader is read, and a new input starts with one of them', () => {
  const included = includedShaders();
  assert.ok(included.some((f) => f.url === FIRST_SHADER));
  for (const { name } of included) {
    const shader = parseIsf(fs.readFileSync(new URL(`../shaders/${name}`, import.meta.url), 'utf8'));
    assert.ok(shader.inputs.length && shader.description && shader.credit, name);
  }
});

test('shader: a file is read once, and again when it changes; the old one stays until then', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-shaders-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'playout', 'shaders'), { recursive: true });
  const file = path.join(root, 'playout', 'shaders', 'my own.fs');
  const url = '/files/playout/shaders/my%20own.fs';
  let changes = 0;
  const shaders = createShaders({ root, fileUrl: () => '', onChange: () => changes++ });
  assert.match((await shaders.read(url)).error, /does not exist/);
  fs.writeFileSync(file, isf({ DESCRIPTION: 'one' }));
  shaders.changed('playout', { op: 'put', path: 'shaders/other.fs' });
  assert.match((await shaders.read(url)).error, /does not exist/, 'another file');
  shaders.changed('playout', { op: 'put', path: 'shaders/my own.fs' });
  while (changes < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(shaders.files.get(url).isf.description, 'one');
  fs.writeFileSync(file, isf({ DESCRIPTION: 'two' }));
  assert.equal((await shaders.read(url)).isf.description, 'one', 'nobody said that it changed');
  assert.equal((await shaders.read(url, { again: true })).isf.description, 'two');
  assert.equal((await shaders.read(FIRST_SHADER)).error, undefined);
  for (const bad of ['/ext/playout/shaders/../manifest.json', '/files/../../etc/x.fs', '/ext/shell/x.fs']) assert.ok((await shaders.read(bad)).error, bad);
});

test('shader: derive writes the graph and, ahead of it, the uniforms; a new value changes only these', () => {
  const at = (params, shaders, more = {}) => {
    const snapshot = new Map(
      Object.entries({
        'gst/status': { elements: { glshader: true }, gpu: { version: '4.1 Metal' }, ...more },
        'playout/input/bg': { name: 'Background', kind: 'shader', shader: '/files/playout/shaders/x.fs', width: 1280, height: 720, frameRate: 50, always: true, params },
      }).map(([k, value]) => [k, { value, updated: 1 }]),
    );
    const { entries } = desiredKeys(snapshot, { mixers: new Map(), activeInputs: ['bg'], shaders });
    return { keys: [...entries.keys()].filter((k) => k.startsWith('gst/')), value: (k) => entries.get(k)?.value };
  };
  const PRODUCER = 'gst/producer/in=bg';
  const shaders = new Map([['/files/playout/shaders/x.fs', { isf: parseIsf(isf({ INPUTS })) }]]);
  const one = at({ speed: 1 }, shaders);
  assert.deepEqual(one.keys, [`${PRODUCER}/uniforms`, PRODUCER]);
  assert.equal(one.value(`${PRODUCER}/uniforms`).isf_p_speed, 1);
  const { pipeline, has_video, has_audio } = one.value(PRODUCER);
  assert.match(pipeline, /^gltestsrc is-live=true pattern=black ! video\/x-raw\(memory:GLMemory\),format=RGBA,width=1280,height=720,framerate=50\/1 ! glshader name="?shader"? /);
  assert.deepEqual([has_video, has_audio], [true, false]);
  const two = at({ speed: 2 }, shaders);
  assert.deepEqual(two.value(PRODUCER), one.value(PRODUCER), 'the graph goes on');
  assert.equal(two.value(`${PRODUCER}/uniforms`).isf_p_speed, 2);

  assert.deepEqual(at({}, new Map()).keys, [], 'the file is still being read');
  const broken = at({}, new Map([['/files/playout/shaders/x.fs', { error: 'the shader has no main()' }]]));
  assert.deepEqual(broken.keys, []);
  assert.match(broken.value('playout/input/bg/status').error, /has no main/);
  assert.equal(at({}, shaders, { elements: {} }).value('playout/input/bg/status').code, 'gl-runtime');
  assert.match(at({}, shaders, { gpu: { version: 'OpenGL ES 3.2 Mesa' } }).value(PRODUCER).pipeline, /#version 100/);
});

test('shader: a changed parameter writes the uniforms alone, and they go with the input', async () => {
  const data = new Map();
  const kv = { keys: async () => [...data.keys()], fetch: async (k) => data.get(k), put: async (k, v) => data.set(k, v), delete: async (k) => data.delete(k) };
  const derive = createDerive(kv);
  const shaders = new Map([['/files/playout/shaders/x.fs', { isf: parseIsf(isf({ INPUTS })) }]]);
  const sync = async (input) => {
    const snapshot = new Map(Object.entries({ 'gst/status': { elements: { glshader: true } }, ...(input && { 'playout/input/bg': input }) }).map(([k, value]) => [k, { value, updated: 1 }]));
    const { written, deleted } = await derive.sync(snapshot, { mixers: new Map(), activeInputs: input ? ['bg'] : [], shaders });
    return [...written, ...deleted].filter((k) => k.startsWith('gst/')).sort();
  };
  const input = { name: 'Background', kind: 'shader', shader: '/files/playout/shaders/x.fs', params: { speed: 1 } };
  const both = ['gst/producer/in=bg', 'gst/producer/in=bg/uniforms'];
  assert.deepEqual(await sync(input), both);
  assert.deepEqual(await sync({ ...input, params: { speed: 2 } }), [both[1]]);
  assert.deepEqual(await sync(null), both);
  assert.equal([...data.keys()].some((k) => k.startsWith('gst/')), false);
});

test('shader: a record without a file, or with parameters that are not an object, is refused', () => {
  assert.equal(inputRecordProblem({ kind: 'shader', shader: FIRST_SHADER, params: { speed: 1 } }), null);
  assert.match(inputRecordProblem({ kind: 'shader' }), /needs a file/);
  assert.match(inputRecordProblem({ kind: 'shader', shader: FIRST_SHADER, params: [1] }), /params/);
});
