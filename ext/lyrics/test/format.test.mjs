// Song files as verses: repeats of a heading, where a verse starts in the file, and verses written back as text.
import assert from 'node:assert/strict';
import test from 'node:test';
import { isPlain, readSong, toSections, toText } from '../format.js';
import { followVerse } from '../follow.js';

const verses = (raw, filename) => toSections(readSong(raw, { filename }));
const brief = (list) => list.map((s) => `${s.name}:${s.text.replaceAll('\n', '/')}`);

test('a heading with nothing under it repeats the last section of that name', () => {
  const md = '# intro\n[C][G]\n\n# Refren\n[C]Ako je [G]nebo\n\n# sloha 1\nprvá\n\n# refren\n\n# intro\n\n# sloha 2\n\n# refren\nnový\n\n# refren\n';
  assert.deepEqual(brief(verses(md, 'a.md')), ['Refren:Ako je nebo', 'sloha 1:prvá', 'refren:Ako je nebo', 'refren:nový', 'refren:nový']);
  const txt = '[Chorus]\nA\nB\n\n[Verse 1]\nC\n\n[chorus]\n\n[Bridge]\n\nno name';
  assert.deepEqual(brief(verses(txt, 'a.txt')), ['Chorus:A/B', 'Verse 1:C', 'chorus:A/B', 'Bridge:no name']);
});

test('in text a name holds for the verses below it, and alone repeats them all', () => {
  const txt = 'before\n\n[Chorus]\nA\n\nB\n\n[]\nC\n\nD\n\n[chorus]\n\n[Chorus]\n\nE\n\n[Chorus]\n';
  assert.deepEqual(brief(verses(txt, 'a.txt')), [':before', 'Chorus:A', 'Chorus:B', ':C', ':D', 'chorus:A', 'chorus:B', 'Chorus:A', 'Chorus:B', 'Chorus:E', 'Chorus:A', 'Chorus:B', 'Chorus:E']);
  assert.deepEqual(verses(txt, 'a.txt').slice(5, 7).map((s) => txt.slice(s.at).split('\n')[0]), ['[Chorus]', 'B'], 'each where it is written');
  assert.deepEqual(brief(verses('<h2>All</h2>\n<p>A</p>\n\n<p>B</p>\n\n[X]\n<p>C</p>\n\n<p>D</p>', 'a.txt')), ['All:A', ':B', 'X:C', ':D'], 'in HTML each block has its own');
});

test('a verse knows where its words start in the file, a repeat where they are written', () => {
  const md = 'before\n# sloha\nprvá\n\n# refren\ndruhá\n\n# sloha\n';
  assert.deepEqual(verses(md, 'a.md').map((s) => md.slice(s.at).split('\n')[0]), ['before', '# sloha', '# refren', '# sloha']);
  assert.equal(verses(md, 'a.md')[3].at, md.indexOf('# sloha'));
  const txt = '\n\nfirst\n\n\n  [B]\nsecond\n\n[b]';
  assert.deepEqual(verses(txt, 'a.txt').map((s) => txt.slice(s.at).split('\n')[0]), ['first', '[B]', '[B]']);
});

test('verses written as text read back as the same verses', () => {
  const list = [
    { name: 'V1', text: 'one\ntwo' },
    { name: '', text: '[not a name] three' },
    { name: 'Chorus (x2)', text: 'R&B <3 and <b>tags</b> &lt; &amp;' },
    { name: '', text: 'last' },
  ];
  assert.deepEqual(verses(toText(list), 'x.txt').map(({ name, text }) => ({ name, text })), list);
  assert.equal(toText([{ name: 'a [b]', text: 'x' }]), '[a (b)]\nx\n');
  // A name is written where it changes, and what is sung again is not written again.
  const all = [...'abcab'].map((text) => ({ name: 'All', text }));
  assert.equal(toText(all), '[All]\na\n\nb\n\nc\n\na\n\nb\n');
  const sung = ['C a', 'C b', 'V x', 'C a', 'C b', 'C a', 'C b', ' y', 'C a', 'c a'].map((s) => ({ name: s.split(' ')[0], text: s.split(' ')[1] }));
  assert.equal(toText(sung), '[C]\na\n\nb\n\n[V]\nx\n\n[C]\n\n[C]\n\n[]\ny\n\n[C]\na\n\n[c]\n');
  for (const s of [all, sung]) assert.deepEqual(verses(toText(s), 'x.txt').map(({ name, text }) => ({ name, text })), s);
});

test('Markdown and text without HTML are edited as they are', () => {
  assert.ok(isPlain('a.md', '# x\n<br>y') && isPlain('a.txt', '[V]\nplain <3'));
  assert.ok(!isPlain('a.txt', '<p>x</p>') && !isPlain('a.xml', '<song><lyrics>[V1]\n x</lyrics></song>') && !isPlain('a.json', '{}'));
});

test('the verse on air is found again after an edit', () => {
  const song = (...texts) => texts.map((text) => ({ name: '', text }));
  const at = (before, after, index) => followVerse(song(...before), song(...after), index);
  const four = ['one two three', 'four five six', 'seven eight nine', 'ten eleven'];
  const [a, b, c, d] = four;
  assert.deepEqual(at(four, four, 2), { index: 2, found: true }, 'nothing changed');
  assert.deepEqual(at(four, [a, b, 'seven eight nin', d], 2), { index: 2, found: true }, 'a typo');
  assert.deepEqual(at(four, [a, b, 'all other words', d], 2), { index: 2, found: true }, 'rewritten');
  assert.deepEqual(at(four, ['new', a, b, c, d], 2), { index: 3, found: true }, 'one inserted above');
  assert.deepEqual(at(four, [a, 'new words here', 'four five sx', c, d], 1), { index: 2, found: true }, 'inserted above, and a typo');
  assert.deepEqual(at(four, [c, a, b, d], 2), { index: 0, found: true }, 'moved');
  assert.deepEqual(at([a, 'x y\nz w', d], [a, 'x y', 'z w', d], 1), { index: 1, found: true }, 'split: its first part');
  assert.deepEqual(at(four, [a, c, d], 1), { index: 0, found: false }, 'removed: NEXT takes the verse after it');
  assert.deepEqual(at(four, [a, 'seven eigth nine', d], 1), { index: 0, found: false }, 'removed, and the next one edited');
  assert.deepEqual(at(four, [a, b], 4), { index: 2, found: true }, 'the end slide stays the end');
  assert.deepEqual(at(four, [b], -1), { index: -1, found: true }, 'cleared stays cleared');
  assert.deepEqual(at(['v', 'refrain', 'w', 'refrain'], ['v', 'refrain!', 'w', 'refrain!'], 3), { index: 3, found: true }, 'a repeated chorus');
});
