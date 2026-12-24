/** Pure tests of the Tree panel's model (lib/tree.js) and of the hex text of raw bytes (lib/bytes.js). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesLine, bytesText, parseBytes } from '../lib/bytes.js';
import { idsAbove, KeyTree, previewOf, rowId, treeRows } from '../lib/tree.js';

const VALUES = {
  'demo/list/2': { name: 'Two', cues: [{ at: 1 }, { at: 2 }] },
  'demo/list/10': { name: 'Ten' },
  'demo/list/2/level': 0.5,
  'other/on': true,
};
function setup() {
  const tree = new KeyTree();
  for (const domain of ['demo', 'other', 'unread']) tree.addDomain(domain);
  for (const key of Object.keys(VALUES)) tree.add(key);
  const rows = (open = [], filter = '') => treeRows(tree, { valueOf: (k) => VALUES[k], isOpen: (id) => open.includes(id), isRead: (d) => d !== 'unread', filter });
  const text = (...args) => rows(...args).map((r) => `${'  '.repeat(r.depth)}${r.label}${r.open ? ' -' : r.foldable ? ' +' : ''}`);
  return { tree, rows, text };
}

test('rows are made of what is unfolded: chunks in number order, the fields of a value, then the keys below it', () => {
  const { rows, text } = setup();
  assert.deepEqual(text(), ['demo +', 'other +', 'unread +']);
  const open = ['demo', 'demo/list', 'demo/list/2', rowId('demo/list/2', ['cues']), rowId('demo/list/2', ['cues', 1])];
  assert.deepEqual(text(open), ['demo -', '  list -', '    2 -', '      name', '      cues -', '        0 +', '        1 -', '          at', '      level', '    10 +', 'other +', 'unread +']);
  const at = rows(open).find((r) => r.label === 'at');
  assert.deepEqual([at.key, at.path, at.value], ['demo/list/2', ['cues', 1, 'at'], 2]);
  assert.deepEqual(rows(open).filter((r) => r.depth === 3).map((r) => `${r.pos}/${r.size}`), ['1/3', '2/3', '3/3'], 'a record counts its fields and the keys below it together');
  assert.deepEqual(idsAbove(at.key, at.path), ['demo', 'demo/list', 'demo/list/2', rowId('demo/list/2', ['cues']), rowId('demo/list/2', ['cues', 1])]);
});

test('a filter unfolds down to the keys it finds, and no further', () => {
  const { text } = setup();
  assert.deepEqual(text([], 'LIST/2'), ['demo -', '  list -', '    2 +']);
  assert.deepEqual(text([], 'level'), ['demo -', '  list -', '    2 -', '      level']);
  assert.deepEqual(text(['demo'], 'demo'), ['demo -', '  list +']);
  assert.deepEqual(text([], 'nothing'), []);
});

test('keys sort alike on every station, whatever its language', () => {
  const tree = new KeyTree();
  for (const domain of ['config', 'channel', 'ext', 'item10', 'item9']) tree.addDomain(domain);
  assert.deepEqual(treeRows(tree, { valueOf() {}, isOpen: () => false }).map((r) => r.label), ['channel', 'config', 'ext', 'item9', 'item10']);
});

test('a deleted key takes the chunks that led only to it, never the domain', () => {
  const { tree, text } = setup();
  tree.remove('demo/list/2');
  assert.deepEqual(text(['demo', 'demo/list', 'demo/list/2']).slice(0, 5), ['demo -', '  list -', '    2 -', '      level', '    10 +'], 'keys below it stay');
  for (const key of ['demo/list/2/level', 'demo/list/10', 'demo/never/was']) tree.remove(key);
  assert.deepEqual(text(['demo']), ['demo', 'other +', 'unread +']);
});

test('a preview is one line, cut short', () => {
  assert.equal(previewOf({ name: 'A\nB', list: [1, null, true], none: {} }), '{name: "A\\nB", list: [1, null, true], none: {}}');
  assert.equal(previewOf('text'), '"text"');
  assert.equal(previewOf(Array.from({ length: 1e5 }, (_, i) => i), 20).length, 21);
  assert.equal(previewOf(Uint8Array.of(1, 255)), '‹2 B: 01 ff›');
});

test('bytes are hex text and back', () => {
  const bytes = Uint8Array.from({ length: 20 }, (_, i) => i * 13);
  assert.equal(bytesText(bytes).split('\n').length, 2);
  assert.deepEqual(parseBytes(bytesText(bytes)), bytes);
  assert.deepEqual(parseBytes('0AfF'), Uint8Array.of(10, 255));
  assert.deepEqual([parseBytes('0'), parseBytes('zz'), parseBytes('')], [null, null, new Uint8Array(0)]);
  assert.equal(bytesLine(bytes, 2), '‹20 B: 00 0d …›');
});
