/**
 * Pure tests for public/schema-form.js's field-kind resolution. No hub, no browser.
 * The Inspector and the schema-driven KV/rundown editors share this function, so a
 * graphic's declared field type must resolve to the same control everywhere.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fieldKind } from '../public/schema-form.js';

test('multiline declarations resolve to a textarea', () => {
  // The bundled OGraf/GDD graphics declare ProCue's `ftype: "textarea"`.
  assert.equal(fieldKind({ type: 'string', v_procue: { ftype: 'textarea' } }), 'textarea');
  assert.equal(fieldKind({ type: 'string', gddType: 'multi-line' }), 'textarea');
  assert.equal(fieldKind({ type: 'string', 'x-ui': { widget: 'textarea' } }), 'textarea');
  assert.equal(fieldKind({ type: 'string', format: 'multiline' }), 'textarea');
});

test('other field types keep their controls', () => {
  assert.equal(fieldKind({ type: 'string', v_procue: { ftype: 'color' } }), 'color');
  assert.equal(fieldKind({ type: 'boolean' }), 'checkbox');
  assert.equal(fieldKind({ type: 'number' }), 'number');
  assert.equal(fieldKind({ type: 'object' }), 'json');
  assert.equal(fieldKind({ type: 'string' }), 'text');
});
