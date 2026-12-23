// An edited song keeps the format of its file: only the edited verses change in it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readSong, toSections, toText } from '../format.js';
import { emptySong, retitleSong, rewriteSong } from '../write.js';

const typed = (text) => toSections(readSong(text, { format: 'text' })).map(({ name, text: words }) => ({ name, text: words }));
const opened = (raw, filename) => toText(toSections(readSong(raw, { filename })));
/** The song edited as the editor does it: its text changed by `fn`, then saved into the file. */
const edit = (raw, filename, fn) => rewriteSong(raw, typed(fn(opened(raw, filename))), { filename });
const names = (raw, filename) => toSections(readSong(raw, { filename })).map((s) => s.name).join(' ');

const OPENLYRICS = `<?xml version='1.0' encoding='UTF-8'?>
<song xmlns="http://openlyrics.info/namespace/2009/song" version="0.8">
  <properties>
    <titles>
      <title>Víno</title>
    </titles>
    <verseOrder>v1 c1 v2 c1</verseOrder>
    <authors>
      <author>N. N. &amp; Co</author>
    </authors>
  </properties>
  <lyrics>
    <verse name="v1">
      <lines><chord name="D"/>prvý riadok<br/><tag name="it">druhý</tag> riadok</lines>
    </verse>
    <verse name="c1">
      <lines>refrén</lines>
    </verse>
    <verse name="v2">
      <lines>tretí &amp; štvrtý</lines>
    </verse>
  </lyrics>
</song>
`;

test('OpenLyrics: a typo changes its line, and nothing else in the file', () => {
  assert.equal(opened(OPENLYRICS, 'a.xml'), '[V1]\nprvý riadok\ndruhý riadok\n\n[C1]\nrefrén\n\n[V2]\ntretí & štvrtý\n\n[C1]\n', 'a verse sung again is its name');
  assert.equal(edit(OPENLYRICS, 'a.xml', (t) => t), OPENLYRICS);
  assert.equal(edit(OPENLYRICS, 'a.xml', (t) => t.replace('refrén', 'refrén <3 & R')), OPENLYRICS.replace('<lines>refrén', '<lines>refrén &lt;3 &amp; R'));
  assert.equal(edit(OPENLYRICS, 'a.xml', (t) => t.replace('prvý', 'Prvý')), OPENLYRICS.replace('prvý', 'Prvý'), 'the other line keeps its formatting, this one its chord');
});

test('OpenLyrics: verses added, removed, varied and sung again', () => {
  const added = edit(OPENLYRICS, 'a.xml', (t) => `${t}\n[Most]\nnový\nmost\n\n[C1]\n`);
  assert.match(added, /<verseOrder>v1 c1 v2 c1 b1 c1<\/verseOrder>/);
  assert.match(added, /<\/verse>\n {4}<verse name="b1">\n {6}<lines>nový<br\/>most<\/lines>\n {4}<\/verse>/);
  assert.equal(names(added, 'a.xml'), 'V1 C1 V2 C1 B1 C1');
  const removed = edit(OPENLYRICS, 'a.xml', (t) => t.replace('[V2]\ntretí & štvrtý\n\n', ''));
  assert.equal(removed, OPENLYRICS.replace('v1 c1 v2 c1', 'v1 c1 c1').replace(/\n {4}<verse name="v2">[\s\S]*?<\/verse>/, ''));
  const varied = edit(OPENLYRICS, 'a.xml', (t) => t.replace(/\[C1\]\n$/, '[C1]\nrefrén naposledy\n'));
  assert.equal(names(varied, 'a.xml'), 'V1 C1 V2 C2', 'other words under the same name are another verse');
  const renamed = edit(OPENLYRICS, 'a.xml', (t) => t.replaceAll('[C1]', '[Refrén 2]'));
  assert.equal(renamed, OPENLYRICS.replaceAll('c1', 'c2'));
  assert.equal(names(edit(OPENLYRICS, 'a.xml', (t) => `bez mena\n\n${t}`), 'a.xml'), 'V3 V1 C1 V2 C1', 'a verse with no name takes a free one');
});

test('OpenLyrics: page breaks, translations and formatting over several lines', () => {
  const paged = OPENLYRICS.replace('refrén</lines>', 'prvá<p style="page-break-after: always;"/>druhá</lines>');
  assert.equal(names(paged, 'a.xml'), 'V1 C1 C1b V2 C1 C1b');
  const out = edit(paged, 'a.xml', (t) => t.replace('druhá', 'Druhá'));
  assert.equal(toSections(readSong(out, { filename: 'a.xml' })).map((s) => s.text).join('|'), 'prvý riadok\ndruhý riadok|prvá|Druhá|tretí & štvrtý|prvá|Druhá');
  const two = OPENLYRICS.replace('<verse name="c1">', '<verse name="c1" lang="en">\n      <lines>chorus</lines>\n    </verse>\n    <verse name="c1" lang="sk">');
  assert.equal(edit(two, 'a.xml', (t) => t.replace('refrén', 'Refrén')), two.replace('refrén', 'Refrén'));
  const span = OPENLYRICS.replace('refrén</lines>', '<tag name="it">a a a<br/>b b b</tag><br/>c c c</lines>');
  assert.match(edit(span, 'a.xml', (t) => t.replace('a a a\n', '')), /<lines>b b b<br\/>c c c<\/lines>/, 'half a tag is no tag');
});

test('OpenLyrics: a chorus written on two slides is sung on both each time', () => {
  const out = edit(OPENLYRICS, 'a.xml', (t) => t.replace('refrén\n', 'refrén\n\ndruhá strana\n'));
  assert.match(out, /<verseOrder>v1 c1 c2 v2 c1 c2<\/verseOrder>/);
  assert.equal(opened(out, 'a.xml'), '[V1]\nprvý riadok\ndruhý riadok\n\n[C1]\nrefrén\n\n[C2]\ndruhá strana\n\n[V2]\ntretí & štvrtý\n\n[C1]\n\n[C2]\n');
});

test('OpenSong: chords and comments stay, new verses join the order', () => {
  const song = '<song>\r\n  <title>T</title>\r\n  <author>A</author>\r\n  <presentation>V1 C V1</presentation>\r\n  <lyrics>[V1]\r\n.D   G\r\n one two\r\n three\r\n;soft\r\n[C]\r\n chorus\r\n</lyrics>\r\n</song>\r\n';
  assert.equal(edit(song, 'a.xml', (t) => t), song);
  assert.equal(edit(song, 'a.xml', (t) => t.replace('two', 'TWO')), song.replace('two', 'TWO'));
  assert.equal(
    edit(song, 'a.xml', (t) => `${t.replace('three', 'three\nfour')}\n[Bridge]\nR&B\n`),
    song.replace('V1 C V1', 'V1 C V1 B1').replace(' three\r\n', ' three\r\n four\r\n').replace(' chorus\r\n', ' chorus\r\n[B1]\r\n R&amp;B\r\n'),
  );
});

test('ProPresenter: slides keep their notes, size and place', () => {
  const slide = (text, more = {}) => ({ enabled: true, notes: '', text, label: '', size: { width: 1920 }, ...more });
  const data = { presentation: { id: { name: 'T', uuid: 'x' }, groups: [{ name: 'Verse', color: { red: 1 }, slides: [slide(''), slide('one\rtwo', { notes: 'slowly' }), slide('off', { enabled: false }), slide('three', { label: 'End' })] }] } };
  const raw = JSON.stringify(data, null, 2);
  const slides = (out) => JSON.parse(out).presentation.groups[0].slides;
  assert.equal(edit(raw, 'a.json', (t) => t), raw);
  assert.equal(edit(raw, 'a.json', (t) => t.replace('two', 'TWO')), raw.replace('two', 'TWO'));
  const added = slides(edit(raw, 'a.json', (t) => t.replace('[End]', '[Chorus]\nnew\nwords\n\n[End]')));
  assert.deepEqual(added.map((s) => [s.text, s.label, s.notes, s.enabled]), [['', '', '', true], ['one\rtwo', '', 'slowly', true], ['new\rwords', 'Chorus', '', true], ['off', '', '', false], ['three', 'End', '', true]]);
  assert.deepEqual(added[2].size, { width: 1920 });
  assert.deepEqual(slides(edit(raw, 'a.json', () => '[End]\nthree\n')).map((s) => s.text), ['', 'off', 'three']);
});

test('text with HTML: headings, paragraphs and formatting stay', () => {
  const song = '<p></p>\n\n<h2>Chorus</h2>\n<p>keep it <b>a</b> buck\nthese folk</p>\n\n<p>one</p>\n<p>two<br>three</p>\n';
  assert.equal(edit(song, 'a.txt', (t) => t), song);
  assert.equal(edit(song, 'a.txt', (t) => t.replace('these folk', 'these <3 folk')), song.replace('these folk', 'these <3 folk'));
  assert.equal(edit(song, 'a.txt', (t) => t.replace('one\n', '')), '<p></p>\n\n<h2>Chorus</h2>\n<p>keep it <b>a</b> buck\nthese folk</p>\n\n<p>two<br>three</p>\n');
  assert.equal(edit(song, 'a.txt', (t) => t.replace('[Chorus]', '[Bridge]\nnew\nwords\n\n[Refrén]')), song.replace('<h2>Chorus</h2>', '<h2>Bridge</h2>\n<p>new\nwords</p>\n\n<h2>Refrén</h2>'));
});

test('text with HTML: a name on every slide is one name to edit', () => {
  const song = '<h2>Vsetci</h2>\n<p>a</p>\n\n<h2>Vsetci</h2>\n<p>b</p>\n\n<h2>Solo</h2>\n<p>c</p>\n\n<h2>Vsetci</h2>\n<p>a</p>\n\n<h2>Vsetci</h2>\n<p>b</p>\n';
  assert.equal(opened(song, 'a.txt'), '[Vsetci]\na\n\nb\n\n[Solo]\nc\n\n[Vsetci]\n');
  assert.equal(edit(song, 'a.txt', (t) => t), song);
  assert.equal(edit(song, 'a.txt', (t) => t.replaceAll('Vsetci', 'Zbor')), song.replaceAll('Vsetci', 'Zbor'));
  assert.equal(edit(song, 'a.txt', () => 'a\n\nb\n\nc\n\na\n\nb\n'), song.replace(/<h2>.*<\/h2>\n/g, ''), 'no names at all');
  assert.equal(edit(song, 'a.txt', (t) => t.replace('a\n', 'a!\n')), song.replaceAll('<p>a</p>', '<p>a!</p>'), 'a fix is everywhere it is sung');
});

test('a song whose file is gone is written anew in its format', () => {
  for (const name of ['a.xml', 'a.json']) {
    const out = rewriteSong(emptySong(name, 'R & B'), typed('[C1]\nrefrén\n\n[]\nverš\n\n[C1]\n'), { filename: name });
    assert.equal(readSong(out, { filename: name }).title, 'R & B');
    assert.equal(opened(out, name).replace('[V1]', '[]'), '[C1]\nrefrén\n\n[]\nverš\n\n[C1]\n');
  }
});

test('a new title: in the file where the format holds it, and in the file name', () => {
  const titled = (raw, title, stem, filename = 'a.xml') => retitleSong(raw, title, { stem, filename });
  assert.deepEqual(titled(OPENLYRICS, 'Nové <víno> & R/B?', 'Víno (N. N.)'), { raw: OPENLYRICS.replace('<title>Víno<', '<title>Nové &lt;víno&gt; &amp; R/B?<'), stem: 'Nové _víno_ & R_B_ (N. N.)' });
  assert.equal(titled(OPENLYRICS, 'Víno 2', 'vino_').stem, 'Víno 2_', 'the case and the accents of the file name do not matter');
  for (const other of ['Vínovica', '12', 'Ví']) assert.equal(titled(OPENLYRICS, 'Nové', other).stem, 'Nové', `${other} is not named after the title`);
  const two = OPENLYRICS.replace('</title>', '</title>\n      <title lang="en">Wine</title>\n      <title>Víno</title>');
  assert.equal(titled(two, 'Nové', 'Víno').raw, two.replaceAll('>Víno<', '>Nové<'), 'the title in another language stays');
  const slides = JSON.stringify({ presentation: { id: { name: 'T', uuid: 'x' }, groups: [] } }, null, 2);
  assert.deepEqual(titled(slides, 'U', 'T.pro', 'a.json'), { raw: slides.replace('"T"', '"U"'), stem: 'U.pro' });
  assert.deepEqual(titled('<p>one</p>', 'U', 'T', 'a.txt'), { raw: '<p>one</p>', stem: 'U' });
  assert.deepEqual(titled('# a\nb', 'U', 'T', 'a.md'), { raw: '# a\nb', stem: 'U' });
});
