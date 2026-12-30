/**
 * Pure tests for public/schema-form.js's field-kind resolution. No hub, no browser.
 * The Inspector and the schema-driven KV/rundown editors share this function, so a
 * graphic's declared field type must resolve to the same control everywhere.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fieldInfo, describeLink, fieldKind, fitsSegmented, formatDuration, formatLength, formatLink, formatRunningTime, formatTimeOfDay, isFullPath, linkMenuItems, matchLink, parseDuration, parseTimeOfDay, recordChoices, several, suggestFrom, typedValue, unitOf } from '../public/schema-form.js';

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

test('a number typed where a type takes numbers and texts is a number', () => {
  const mixed = { type: ['number', 'string', 'boolean'] };
  assert.deepEqual(['1', '-0.5', '.5', ' 2 ', '1.'].map((v) => typedValue(mixed, v)), [1, -0.5, 0.5, 2, 1]);
  assert.deepEqual(['', '-', 'go', '1 2', '1e3', '0x10'].map((v) => typedValue(mixed, v)), ['', '-', 'go', '1 2', '1e3', '0x10']);
  assert.equal(typedValue({ type: 'string' }, '1'), '1');
  assert.equal(typedValue({}, '1'), '1');
});

// ── live links: the strings a link menu renders and copies (the grammar's owner is the extension) ──
const targets = [
  { liveKey: 'lyrics/live', label: 'Lyrics', fields: [{ path: 'text', label: 'Text' }, { path: 'title', label: 'Title' }], visibility: 'visible' },
  { liveKey: 'media/program/live', label: 'Media · Program', fields: [{ path: 'file', label: 'File' }], visibility: null },
];

test('a link string names a value: "<key>" or "<key>#<path>"', () => {
  assert.equal(formatLink('lyrics/live', 'text'), 'lyrics/live#text');
  assert.equal(formatLink('media/program/volume'), 'media/program/volume');
  assert.equal(formatLink('lyrics/live', ''), 'lyrics/live');
});

test('a link to a declared value is described by it, any other link by itself', () => {
  assert.equal(describeLink('lyrics/live#text', targets), 'Lyrics · Text');
  assert.equal(describeLink('lyrics/live', targets), 'Lyrics'); // the whole record
  assert.equal(describeLink('lyrics/live#title', targets), 'Lyrics · Title');
  assert.equal(describeLink('lyrics/live#text', targets, { visibility: true }), 'Lyrics'); // a visibility link names the record
  assert.equal(describeLink('lyrics/live#other', targets), 'Lyrics · other'); // an undeclared path of a declared key
  assert.equal(describeLink('other/key#x', targets), 'other/key#x');
  assert.equal(describeLink(null, targets), '');
});

test('matchLink finds the declared field, or the target for an undeclared path', () => {
  assert.deepEqual(matchLink('lyrics/live#text', targets), { target: targets[0], field: { path: 'text', label: 'Text' } });
  assert.deepEqual(matchLink('lyrics/live#other', targets), { target: targets[0], field: { path: 'other' } });
  assert.equal(matchLink('other/key#x', targets), null);
});

test('the link menu offers the declared values, then any key and unlink', async () => {
  const writes = [];
  const link = { get: () => null, set: (l) => writes.push(l), targets: () => targets, t: (k) => k, prompt: async () => null };
  const items = linkMenuItems(link);
  assert.deepEqual(items[0], { group: 'Lyrics' });
  assert.equal(items[1].label, 'Text');
  assert.equal(items[1].title, 'lyrics/live#text');
  items[1].onClick();
  assert.deepEqual(writes, ['lyrics/live#text']);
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
    prompt: async () => ' custom/key#path ',
    validate: (s) => s.startsWith('custom/'),
    onError: (err) => errors.push(err.message),
  };
  const items = linkMenuItems(link);
  await items.at(-2).onClick();
  assert.deepEqual(writes, ['custom/key#path']);
  const bad = { ...link, prompt: async () => 'nope' };
  await linkMenuItems(bad).at(-2).onClick();
  assert.deepEqual(writes, ['custom/key#path']); // a rejected link is never written
  assert.deepEqual(errors, ['link.invalid']);
});

test('durations show only their non-zero units, unpadded', () => {
  assert.equal(formatDuration(0), '', 'zero shows nothing');
  assert.equal(formatDuration(0.5), '0.5');
  assert.equal(formatDuration(90), '1m30');
  assert.equal(formatDuration(20), '20', 'seconds have no unit');
  assert.equal(formatDuration(3600), '1h', 'no zero units');
  assert.equal(formatDuration(3605), '1h0m5', 'seconds after hours cannot be taken for minutes');
  assert.equal(formatDuration(7500), '2h5m');
  assert.equal(formatDuration(93784.25), '1d2h3m4.25');
  assert.equal(formatDuration(-61), '-1m1');
  assert.equal(formatDuration(null), '—');
  assert.deepEqual([63.487, 89.96, 0.04, 0, undefined].map(formatLength), ['1m3', '1m30', '1', '', ''], 'a measured length, in whole seconds');
});

test('a running time is in whole seconds that always show', () => {
  const shown = { 0: '0', 3.24: '3', 59.99: '59', 60: '1m0', 3600: '1h0m0', 3723.2: '1h2m3', 31621: '8h47m1' };
  for (const [sec, text] of Object.entries(shown)) assert.equal(formatRunningTime(Number(sec)), text);
  assert.equal(formatRunningTime(-1), '0');
});

test('the help of a duration does not say the unit it is stored in', () => {
  const wait = { title: 'Wait (ms)', description: 'Before the next cue' };
  assert.equal(fieldInfo({ ...wait, 'x-ui': { widget: 'duration' } }, 'postWait'), 'Before the next cue');
  assert.equal(fieldInfo(wait, 'postWait'), 'Wait (ms) — Before the next cue', 'a plain number does');
});

test('typed durations accept unit groups, clock notation and plain seconds', () => {
  assert.equal(parseDuration('1d2h3m4.5s'), 93784.5);
  assert.equal(parseDuration('01m30s'), 90);
  assert.equal(parseDuration('2h 5m'), 7500);
  assert.equal(parseDuration('250ms'), 0.25);
  assert.equal(parseDuration('5m250ms'), 300.25);
  assert.equal(parseDuration('1:30'), 90);
  assert.equal(parseDuration('1:02:03'), 3723);
  assert.equal(parseDuration('12,5'), 12.5);
  for (const sec of [0.25, 5, 20.5, 60, 90, 60.25, 3600, 3605, 3600.5, 7500, 86405, 93784.25, -61]) assert.equal(parseDuration(formatDuration(sec)), sec, `${formatDuration(sec)} types back`);
  assert.equal(parseDuration('soon'), null);
  assert.equal(parseDuration('1::2'), null);
  assert.equal(parseDuration(''), null);
});

test('a time of day is stored as a clock and shown like a duration', () => {
  const shown = { '09:55': '9h55m', '18:30:15': '18h30m15', '10:00': '10h', '00:00': '0h', '00:30': '0h30m', '00:00:05': '0h0m5' };
  for (const [time, text] of Object.entries(shown)) {
    assert.equal(formatTimeOfDay(time), text);
    assert.equal(parseTimeOfDay(text), time, `${text} types back`);
  }
  assert.equal(formatTimeOfDay(undefined), '');
  for (const text of ['9:55', '9.55', '955', '9h55', '9h 55m', '09H55M', '9h55m0s']) assert.equal(parseTimeOfDay(text), '09:55', text);
  assert.equal(parseTimeOfDay('18'), '18:00');
  assert.equal(parseTimeOfDay(''), '');
  for (const text of ['24h', '9h60m', 'soon', '1d', '9m55h']) assert.equal(parseTimeOfDay(text), null, text);
});

test('a number property takes its unit from x-ui or from its title', () => {
  assert.equal(unitOf({ title: 'Attack (ms)' }), 'ms');
  assert.equal(unitOf({ title: 'Frequency (Hz)' }), 'Hz');
  assert.equal(unitOf({ title: 'Safe area (% inset)' }), null); // not a bare unit
  assert.equal(unitOf({ title: 'Gain (dB)', 'x-ui': { unit: '' } }), null); // switched off
  assert.equal(unitOf({ 'x-ui': { unit: '%' } }), '%');
});

test('several values are one value while they are equal', () => {
  assert.equal(several([3, 3]), 3);
  assert.equal(several([undefined, undefined]), undefined);
  assert.deepEqual(several([{ x: 1 }, { x: 1 }]), { x: 1 });
  assert.deepEqual(several([1, 2, 1]).values, [1, 2, 1]);
  assert.deepEqual(several([0, undefined]).values, [0, undefined]);
  assert.deepEqual(several([{ x: 1 }, { x: 2 }]).values, [{ x: 1 }, { x: 2 }]);
});

test('only small enums become segmented toggles', () => {
  const opts = (...labels) => labels.map((label) => ({ value: label, label }));
  assert.equal(fitsSegmented(opts('Gate', 'Expander')), true);
  assert.equal(fitsSegmented(opts('Only')), false);
  assert.equal(fitsSegmented(opts('a', 'b', 'c', 'd', 'e')), false);
  assert.equal(fitsSegmented(opts('A very long label', 'Another long label')), false);
});

test('a full path is a value for a search field, words are a search', () => {
  for (const path of ['/files/ograf/media/a.mp4', 'https://example.com/clip', 'songs/test/two.txt', 'Hymns 1/Amazing grace.txt']) assert.equal(isFullPath(path), true, path);
  for (const words of ['', '/', '/files/ogr', 'sunset', 'sunset.mp4', 'AC/DC', 'amazing grace']) assert.equal(isFullPath(words), false, words);
});

test('a key pattern offers the records that exist, by their names', async () => {
  const kv = { fetchAll: async (pattern) => (pattern === 'audio/main/*/*/fader' ? new Map([['audio/main/ch/10/fader', 0], ['audio/main/ch/2/fader', 0]]) : new Map([['channel/media/program', { name: 'Program' }], ['channel/media/aux', {}]])) };
  assert.deepEqual(await recordChoices(kv, 'channel/media/*'), [{ value: 'aux', label: 'aux', hint: '' }, { value: 'program', label: 'Program', hint: 'program' }]);
  const nameOf = (value) => ({ 'ch/10': 'Spev\u00e1k' })[value];
  assert.deepEqual((await recordChoices(kv, 'audio/main/*/*/fader', '', { nameOf })).map((x) => x.value), ['ch/2', 'ch/10'], 'numbers in their order');
  assert.deepEqual((await recordChoices(kv, 'audio/main/*/*/fader', 'spevak', { nameOf })).map((x) => x.value), ['ch/10'], 'without diacritics');
  const suggest = suggestFrom(() => assert.fail('a pattern asks no extension'), { kv, delay: 0 });
  assert.deepEqual((await suggest('channel/media/*', 'prog')).map((x) => x.value), ['program']);
});
