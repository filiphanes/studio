/**
 * Pure tests for public/schema-form.js's field-kind resolution. No hub, no browser.
 * The Inspector and the schema-driven KV/rundown editors share this function, so a
 * graphic's declared field type must resolve to the same control everywhere.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeLink, fieldKind, linkMenuItems, linkString, matchLink } from '../public/schema-form.js';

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

// ── live links: the strings a link menu renders and copies (the grammar's owner is the extension) ──
const targets = [
  { liveKey: 'lyrics.live', label: 'Lyrics', fields: [{ path: 'text', label: 'Text' }, { path: 'title', label: 'Title' }], visibility: 'visible' },
  { liveKey: 'media.program.live', label: 'Media · Program', fields: [{ path: 'file', label: 'File' }], visibility: null },
];

test('a link string names a value: "<key>" or "<key>#<path>"', () => {
  assert.equal(linkString('lyrics.live', 'text'), 'lyrics.live#text');
  assert.equal(linkString('dmx.main.master'), 'dmx.main.master');
  assert.equal(linkString('lyrics.live', ''), 'lyrics.live');
});

test('a link to a declared value is described by it, any other link by itself', () => {
  assert.equal(describeLink('lyrics.live#text', targets), 'Lyrics · Text');
  assert.equal(describeLink('lyrics.live', targets), 'Lyrics'); // the whole record
  assert.equal(describeLink('lyrics.live#title', targets), 'Lyrics · Title');
  assert.equal(describeLink('lyrics.live#text', targets, { visibility: true }), 'Lyrics'); // a visibility link names the record
  assert.equal(describeLink('lyrics.live#other', targets), 'Lyrics · other'); // an undeclared path of a declared key
  assert.equal(describeLink('other.key#x', targets), 'other.key#x');
  assert.equal(describeLink(null, targets), '');
});

test('matchLink finds the declared field, or the target for an undeclared path', () => {
  assert.deepEqual(matchLink('lyrics.live#text', targets), { target: targets[0], field: { path: 'text', label: 'Text' } });
  assert.deepEqual(matchLink('lyrics.live#other', targets), { target: targets[0], field: { path: 'other' } });
  assert.equal(matchLink('other.key#x', targets), null);
});

test('the link menu offers the declared values, then any key and unlink', async () => {
  const writes = [];
  const link = { get: () => null, set: (l) => writes.push(l), targets: () => targets, t: (k) => k, prompt: async () => null };
  const items = linkMenuItems(link);
  assert.deepEqual(items[0], { group: 'Lyrics' });
  assert.equal(items[1].label, 'Text');
  assert.equal(items[1].title, 'lyrics.live#text');
  items[1].onClick();
  assert.deepEqual(writes, ['lyrics.live#text']);
  assert.equal(items.at(-2).label, 'link.other');
  assert.equal(items.at(-1).label, 'link.unlink');
  assert.equal(items.at(-1).disabled, true); // nothing to unlink
});

test('a visibility link takes the visibility value of records that declare one', () => {
  const link = { get: () => null, set: () => {}, targets: () => targets, t: (k) => k, prompt: async () => null };
  const items = linkMenuItems(link, { visibility: true });
  assert.equal(items.filter((i) => i.icon === 'dot').length, 1); // media follows its own transport
  assert.equal(items[0].label, 'Lyrics');
  assert.equal(items[0].onClick !== undefined, true);
});

test('the "other key" item checks what the prompt returned', async () => {
  const writes = [];
  const errors = [];
  const link = {
    get: () => null,
    set: (l) => writes.push(l),
    targets: () => targets,
    t: (k) => k,
    prompt: async () => ' custom.key#path ',
    validate: (s) => s.startsWith('custom.'),
    onError: (err) => errors.push(err.message),
  };
  const items = linkMenuItems(link);
  await items.at(-2).onClick();
  assert.deepEqual(writes, ['custom.key#path']);
  const bad = { ...link, prompt: async () => 'nope' };
  await linkMenuItems(bad).at(-2).onClick();
  assert.deepEqual(writes, ['custom.key#path']); // a rejected link is never written
  assert.deepEqual(errors, ['link.invalid']);
});
