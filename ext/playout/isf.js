/**
 * ISF shaders (https://isf.video) for a `shader` input: a GLSL fragment shader behind a JSON comment that names its
 * parameters. Pure functions over the file's text, for the backend (the fragment and the uniforms it gives the engine) and
 * the Inspector (a control for every parameter).
 *
 * Supported are the shaders that draw by themselves in one pass. An image, sound, an imported picture or a buffer that is kept
 * between frames is refused with the reason, so a file that cannot work says so instead of showing black.
 *
 * GStreamer's `glshader` takes its uniforms as single numbers, so each value arrives as `isf_p_<name>` (`_0`, `_1`… for the
 * parts of a color or a point) and a `main` of our own puts them together before it calls the shader's. The engine gives the
 * time: `isf_time`, `isf_delta`, `isf_frame` and `isf_date_0…3` (ext/gst/README.md "Shaders").
 */
import { isObj } from '@studio/util';

const NAME = /^[A-Za-z_]\w{0,63}$/;
const MAX_INPUTS = 64;
const COLOR = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i;
const HEADER = /^\s*\/\*([\s\S]*?)\*\//;

/** What a file needs that a shader input does not have, by the ISF input type. */
const UNSUPPORTED = { image: 'an image', audio: 'sound', audioFFT: 'sound' };

const num = (v, fallback) => (typeof v === 'boolean' ? Number(v) : Number.isFinite(v) ? v : fallback);
const clampTo = (v, { min, max }) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v));
const list = (v) => (Array.isArray(v) ? v : []);
const hex = (v) => Math.round(Math.min(1, Math.max(0, num(v, 0))) * 255).toString(16).padStart(2, '0');

function readJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.replace(/,(\s*[\]}])/g, '$1')); // many shaders leave a comma behind the last item
  }
}

/** One entry of `INPUTS` as `{ name, label, type, default, min?, max?, values?, labels? }`, or null for one that only waits for a click. */
function readInput(entry) {
  const type = String(entry?.TYPE ?? '');
  const name = String(entry?.NAME ?? '');
  if (UNSUPPORTED[type]) throw new Error(`the shader needs ${UNSUPPORTED[type]} ("${name}"); only shaders that draw by themselves are supported`);
  if (!NAME.test(name) || /^(?:gl|isf)_/.test(name)) throw new Error(`${JSON.stringify(name)} is not a usable parameter name`);
  const base = { name, label: String(entry.LABEL || name), type };
  const bounds = {};
  if (Number.isFinite(entry.MIN)) bounds.min = entry.MIN;
  if (Number.isFinite(entry.MAX)) bounds.max = entry.MAX;
  if (type === 'event') return { ...base, hidden: true, default: false };
  if (type === 'bool') return { ...base, default: num(entry.DEFAULT, 0) !== 0 };
  if (type === 'float') {
    const range = { min: bounds.min ?? Math.min(0, num(entry.DEFAULT, 0)), max: bounds.max ?? Math.max(1, num(entry.DEFAULT, 0)) };
    return { ...base, ...range, default: clampTo(num(entry.DEFAULT, 0), range) };
  }
  if (type === 'long') {
    const values = list(entry.VALUES).filter(Number.isInteger);
    if (values.length) return { ...base, values, labels: list(entry.LABELS).map(String), default: values.includes(entry.DEFAULT) ? entry.DEFAULT : values[0] };
    return { ...base, ...bounds, default: clampTo(Math.round(num(entry.DEFAULT, 0)), bounds) };
  }
  if (type === 'color') {
    const [r = 1, g = 1, b = 1, a = 1] = list(entry.DEFAULT);
    return { ...base, default: `#${hex(r)}${hex(g)}${hex(b)}${hex(a)}` };
  }
  if (type === 'point2D') {
    const axis = (i) => ({
      ...(Number.isFinite(entry.MIN?.[i]) ? { min: entry.MIN[i] } : {}),
      ...(Number.isFinite(entry.MAX?.[i]) ? { max: entry.MAX[i] } : {}),
    });
    return { ...base, axes: [axis(0), axis(1)], default: { x: num(entry.DEFAULT?.[0], 0), y: num(entry.DEFAULT?.[1], 0) } };
  }
  throw new Error(`the parameter "${name}" has the unknown type ${JSON.stringify(type)}`);
}

/** A shader file: `{ inputs, body, description, credit }`. Throws an Error that says what is wrong with it. */
export function parseIsf(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const header = HEADER.exec(source);
  let meta;
  try {
    meta = header && readJson(header[1]);
  } catch (err) {
    if (/^\s*\{/.test(header[1])) throw new Error(`the JSON at the top of the shader is broken: ${err.message}`);
  }
  if (!isObj(meta)) throw new Error('this is not an ISF shader: it has no JSON comment at its top');
  const passes = list(meta.PASSES).filter(isObj);
  if (passes.length > 1 || passes.some((pass) => pass.TARGET || pass.PERSISTENT || pass.WIDTH || pass.HEIGHT)) {
    throw new Error('the shader draws in several passes or keeps a picture between frames, which is not supported');
  }
  if (meta.IMPORTED && Object.keys(meta.IMPORTED).length) throw new Error('the shader imports pictures, which is not supported');
  const inputs = list(meta.INPUTS).map(readInput);
  if (inputs.length > MAX_INPUTS) throw new Error(`the shader has more than ${MAX_INPUTS} parameters`);
  if (new Set(inputs.map((i) => i.name)).size !== inputs.length) throw new Error('two parameters of the shader have the same name');
  const code = source.slice(header[0].length);
  if (!/\bvoid\s+main\s*\(/.test(code)) throw new Error('the shader has no main()');
  // The comment leaves its lines behind, so an error of the compiler names the line of the file.
  const body = header[0].replace(/[^\n]/g, '') + code;
  return { inputs, body, description: String(meta.DESCRIPTION ?? ''), credit: String(meta.CREDIT ?? '') };
}

const PARTS = { color: 4, point2D: 2 };
const GLSL_TYPE = { float: 'float', bool: 'bool', event: 'bool', long: 'int', color: 'vec4', point2D: 'vec2' };
const uniformsOf = ({ name, type }) => (PARTS[type] ? Array.from({ length: PARTS[type] }, (_v, i) => `isf_p_${name}_${i}`) : [`isf_p_${name}`]);

function assignment(input) {
  const u = uniformsOf(input);
  if (input.type === 'float') return `${input.name} = ${u[0]};`;
  if (input.type === 'long') return `${input.name} = int(floor(${u[0]} + 0.5));`;
  if (PARTS[input.type]) return `${input.name} = ${GLSL_TYPE[input.type]}(${u.join(', ')});`;
  return `${input.name} = ${u[0]} > 0.5;`;
}

const DESKTOP = ['#version 150', '#define texture2D texture', 'in vec2 v_texcoord;', 'out vec4 isf_FragColor;'];
const EMBEDDED = ['#version 100', 'precision highp float;', 'precision highp int;', 'varying vec2 v_texcoord;', '#define isf_FragColor gl_FragColor'];

/** The vertex shader that goes with it. GStreamer's own is an ES one, which a desktop fragment cannot be linked to; null where it fits. */
export const isfVertex = ({ es = false } = {}) =>
  es
    ? null
    : ['#version 150', 'in vec4 a_position;', 'in vec2 a_texcoord;', 'out vec2 v_texcoord;', 'void main() {', 'gl_Position = a_position;', 'v_texcoord = a_texcoord;', '}', ''].join('\n');

/** The fragment shader `glshader` compiles, for a picture of `width`×`height`; `es` for a machine with OpenGL ES. */
export function isfFragment({ inputs, body }, { width, height, es = false }) {
  const renamed = body
    .replace(/\bvoid\s+main\s*\(\s*(?:void)?\s*\)/, 'void isf_main()')
    .replace(/\bgl_FragColor\b/g, 'isf_FragColor')
    .replace(/\bgl_FragCoord\b/g, 'isf_FragCoord')
    .replace(/\bvv_FragNormCoord\b/g, 'isf_FragNormCoord');
  return [
    ...(es ? EMBEDDED : DESKTOP),
    'uniform float isf_time, isf_delta, isf_frame, isf_date_0, isf_date_1, isf_date_2, isf_date_3;',
    `const vec2 RENDERSIZE = vec2(${Math.round(width)}.0, ${Math.round(height)}.0);`,
    'const int PASSINDEX = 0;',
    'float TIME; float TIMEDELTA; int FRAMEINDEX; vec4 DATE; vec2 isf_FragNormCoord; vec4 isf_FragCoord;',
    ...inputs.flatMap((input) => [`uniform float ${uniformsOf(input).join(', ')};`, `${GLSL_TYPE[input.type]} ${input.name};`]),
    '#line 0', // the next line is the file's first
    renamed,
    'void main() {',
    'TIME = isf_time; TIMEDELTA = isf_delta; FRAMEINDEX = int(isf_frame); DATE = vec4(isf_date_0, isf_date_1, isf_date_2, isf_date_3);',
    // The first line of a picture is the top one, and ISF counts from the bottom.
    'isf_FragNormCoord = vec2(v_texcoord.x, 1.0 - v_texcoord.y);',
    'isf_FragCoord = vec4(isf_FragNormCoord * RENDERSIZE, gl_FragCoord.zw);',
    ...inputs.map(assignment),
    'isf_main();',
    '}',
    '',
  ].join('\n');
}

/** The uniforms of the shader's parameters, `{ name: number }`: a value of `params` that fits, else the shader's own. */
export function isfUniforms({ inputs }, params = {}) {
  const out = {};
  for (const input of inputs) {
    const given = isObj(params) ? params[input.name] : undefined;
    const names = uniformsOf(input);
    if (input.type === 'color') {
      const [, rgb, alpha = 'ff'] = COLOR.exec(given) ?? COLOR.exec(input.default);
      names.forEach((name, i) => (out[name] = parseInt(`${rgb}${alpha}`.slice(i * 2, i * 2 + 2), 16) / 255));
    } else if (input.type === 'point2D') {
      out[names[0]] = clampTo(num(given?.x, input.default.x), input.axes[0]);
      out[names[1]] = clampTo(num(given?.y, input.default.y), input.axes[1]);
    } else if (input.hidden) {
      out[names[0]] = 0;
    } else {
      const value = num(given, Number(input.default));
      out[names[0]] = input.values && !input.values.includes(value) ? input.default : clampTo(value, input);
    }
  }
  return out;
}

/** The schema of a record's `params`: a field for every parameter of the shader. */
export function isfSchema({ inputs }) {
  const number = ({ min, max }) => ({ type: 'number', ...(min === undefined ? {} : { minimum: min }), ...(max === undefined ? {} : { maximum: max }) });
  const field = (input) => {
    if (input.type === 'bool') return { type: 'boolean' };
    if (input.type === 'color') return { type: 'string', pattern: COLOR.source.replace(/a-f/g, 'A-Fa-f'), 'x-ui': { widget: 'color' } };
    if (input.type === 'point2D') {
      const [x, y] = input.axes;
      return { type: 'object', properties: { x: { title: 'X', ...number(x), default: input.default.x }, y: { title: 'Y', ...number(y), default: input.default.y } } };
    }
    if (input.values) return { type: 'integer', enum: input.values, gddOptions: { labels: Object.fromEntries(input.values.map((v, i) => [v, input.labels[i] ?? String(v)])) } };
    return { ...number(input), type: input.type === 'long' ? 'integer' : 'number' };
  };
  return {
    type: 'object',
    properties: Object.fromEntries(inputs.filter((i) => !i.hidden).map((i) => [i.name, { title: i.label, ...field(i), default: i.default }])),
  };
}
