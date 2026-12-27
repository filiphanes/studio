/** Pure tests for public/record-columns.js: the columns a declared record gives (public/record-table.js) and its cell texts. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { columnShape, orderFields, valueText, withUnit } from '../public/record-columns.js';

test('columns: what the panel names, the name, x-ui.order, then as declared', () => {
  const props = { a: {}, c: { 'x-ui': { order: -1 } }, name: {}, b: {} };
  assert.deepEqual(orderFields(props, ['b']), ['b', 'name', 'c', 'a']);
  assert.deepEqual(orderFields(undefined), []);
});

test('columns: names and references stretch, numbers are narrow and right', () => {
  assert.deepEqual(columnShape('name', { type: 'string' }), { width: 'minmax(80px, 1fr)', align: 'left', mono: false, sortable: true });
  assert.deepEqual(columnShape('address', { type: 'integer' }), { width: 'minmax(44px, .25fr)', align: 'right', mono: true, sortable: true });
  assert.equal(columnShape('fixtureType', { type: 'integer', 'x-ui': { pick: 'dmx/fixture-type/*' } }).width, 'minmax(80px, 1fr)', 'a reference stretches');
  assert.equal(columnShape('fadeSec', { type: 'number', 'x-ui': { unit: 's' } }).width, 'minmax(56px, .25fr)', 'a unit takes room');
  assert.equal(columnShape('values', { type: 'array' }).sortable, false);
  assert.equal(columnShape('enabled', { type: 'boolean' }).width, 'minmax(36px, .2fr)');
});

test('cells: a value as text', () => {
  assert.equal(withUnit('1', 'Hz'), '1 Hz');
  assert.equal(withUnit('', 'Hz'), '');
  const cases = [
    [{ type: 'integer' }, 1920, '1920'],
    [{ type: 'integer' }, 0, '0'],
    [{ type: 'number', 'x-ui': { unit: 's' } }, 1.5, '1.5 s'],
    [{ type: 'number', 'x-ui': { unit: '%', factor: 100 } }, 0.07, '7 %'],
    [{ type: 'string' }, undefined, ''],
    [{ type: 'boolean' }, true, '✓'],
    [{ type: 'boolean' }, false, ''],
    [{ type: 'array' }, [1, 2], '2'],
    [{ type: 'object', properties: { x: {}, y: {}, z: {} } }, { x: 1, z: 4 }, '1 / 0 / 4'],
    [{ type: 'object' }, { x: 1 }, '{"x":1}'],
    [{ enum: ['a', 'b'] }, 'b', 'Second'],
  ];
  for (const [schema, value, text] of cases) assert.equal(valueText(schema, value, (v) => ({ b: 'Second' })[v]), text, JSON.stringify(schema));
});
