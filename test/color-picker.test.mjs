/**
 * Pure tests for public/color-picker.js: what a colour field accepts, what it writes, and when it offers alpha.
 * The playout engine parses only #RRGGBB and #RRGGBBAA, so every written value must be one of those.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { colorAlphaOf, formatColor, hsvToRgb, normalizeColor, parseColor, rgbToHsv } from '../public/color-picker.js';

test('typed colours parse from hex, rgb()/rgba() and transparent', () => {
  assert.deepEqual(parseColor('#fff'), { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(parseColor('#f008'), { r: 255, g: 0, b: 0, a: 0x88 / 255 });
  assert.deepEqual(parseColor('1e88e5'), { r: 0x1e, g: 0x88, b: 0xe5, a: 1 });
  assert.deepEqual(parseColor('#1E88E580'), { r: 0x1e, g: 0x88, b: 0xe5, a: 0x80 / 255 });
  assert.deepEqual(parseColor('rgb(10, 20, 30)'), { r: 10, g: 20, b: 30, a: 1 });
  assert.deepEqual(parseColor('rgba(10,20,30,0.5)'), { r: 10, g: 20, b: 30, a: 0.5 });
  assert.deepEqual(parseColor('rgb(10 20 30 / 50%)'), { r: 10, g: 20, b: 30, a: 0.5 });
  assert.deepEqual(parseColor('transparent'), { r: 0, g: 0, b: 0, a: 0 });
  assert.equal(parseColor('#12345'), null);
  assert.equal(parseColor('rgb(300,0,0)'), null);
  assert.equal(parseColor('red'), null);
});

test('written values are #rrggbb, with alpha only where the field takes it', () => {
  assert.equal(normalizeColor('#F00'), '#ff0000');
  assert.equal(normalizeColor('#ff000080'), '#ff0000', 'a field without alpha drops it');
  assert.equal(normalizeColor('#ff000080', { alpha: true }), '#ff000080');
  assert.equal(normalizeColor('#ff0000', { alpha: true }), '#ff0000', 'opaque stays six digits');
  assert.equal(normalizeColor('#ff0000', { alpha: 'always' }), '#ff0000ff');
  assert.equal(normalizeColor('transparent', { alpha: true }), '#00000000');
  assert.equal(normalizeColor('nope'), null);
  assert.equal(formatColor({ r: 255.4, g: -3, b: 127.5, a: 0.5 }, { alpha: true }), '#ff008080');
});

test('alpha is offered from the schema: x-ui.alpha, GDD type or an 8-digit pattern', () => {
  const pattern = '^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$';
  assert.equal(colorAlphaOf({ pattern }), true);
  assert.equal(colorAlphaOf({ pattern, 'x-ui': { alpha: false } }), false);
  assert.equal(colorAlphaOf({ pattern: '^#[0-9a-f]{6}$' }), false);
  assert.equal(colorAlphaOf({ gddType: 'color-rrggbbaa' }), 'always');
  assert.equal(colorAlphaOf({ gddType: 'color-rrggbb' }), false);
  assert.equal(colorAlphaOf({}), false);
});

test('HSV round-trips', () => {
  for (const hex of ['#1e88e5', '#fdd835', '#000000', '#ffffff', '#8e24aa']) {
    const c = parseColor(hex);
    assert.equal(formatColor(hsvToRgb(rgbToHsv(c))), hex);
  }
});
