// The song formats Studio reads beside text, Markdown, OpenLyrics, OpenSong and ProPresenter:
// detection, the words and names they give, and writing an edited song back in its format.
import assert from 'node:assert/strict';
import test from 'node:test';
import { SONG_DATABASE_RE, SONG_EXTENSIONS, SONG_FILE_RE, SONG_LIBRARY_EXTENSIONS, SONG_LIBRARY_RE, detectFormat, isPlain, readSong, toSections, toText } from '../format.js';
import { emptySong, retitleSong, rewriteSong } from '../write.js';

const verses = (raw, filename) => toSections(readSong(raw, { filename }));
const brief = (raw, filename) => verses(raw, filename).map((s) => `${s.name}:${s.text.replaceAll('\n', '/')}`);
const typed = (text) => toSections(readSong(text, { format: 'text' })).map(({ name, text: words }) => ({ name, text: words }));
const opened = (raw, filename) => toText(toSections(readSong(raw, { filename })));
const edit = (raw, filename, fn) => rewriteSong(raw, typed(fn(opened(raw, filename))), { filename });

const CHORDPRO = `{title: Amazing Grace}\n{artist: John Newton}\n{key: G}\n{start_of_verse}\n[G]Amazing grace\n[G]how sweet the sound\n{end_of_verse}\n\n{start_of_chorus}\n[C]Sing it\n{end_of_chorus}\n`;
const SONGBEAMER = `#Title=Nearer\n#Author=Me\n#VerseOrder=Verse 1,Chorus,Verse 1\n---\nVerse 1\nNearer my God\n---\nChorus\nSing\n`;
const EASYSLIDES = `<Easylides><Item><Title1>Easy Song</Title1><Contents>[Verse 1]\nLine one\nLine two\n\n[Chorus]\nRefrain</Contents><SongNumber>7</SongNumber></Item></Easylides>`;
const QUELEA = `<?xml version="1.0" encoding="UTF-8"?>\n<song><title>Quelea Song</title><author>Someone</author><lyrics><section title="Verse 1"><lyrics>first line\nsecond line</lyrics></section><section title="Chorus"><lyrics>refrain</lyrics></section></lyrics></song>`;
const VERSEVIEW = `<songDB><song><name>VerseVIEW Song</name><author>Someone</author><slide><![CDATA[one<BR>two<slide>three]]></slide><slide2><![CDATA[four]]></slide2></song></songDB>`;
const VIDEOSALM = `{Songs:[{Text:"My Song",Author:"Me",Verses:[{Text:"Line A<br>Line B"},{Text:"Amazing [G]grace"}],Sequence:"V C"}]}`;
const MEDIASHOUT = `<MediaShout5_Document><Cues><Cue><Title>MS Song</Title><Author>Someone</Author><Content><Element><Number>1</Number><Type>0</Type><Text>line one\nline two</Text></Element><Element><Number>2</Number><Type>0</Type><Text>second slide</Text></Element></Content></Cue></Cues></MediaShout5_Document>`;

test('formats are detected by content and extension', () => {
  assert.equal(detectFormat('a.cho', CHORDPRO), 'chordpro');
  assert.equal(detectFormat('', CHORDPRO), 'chordpro');
  assert.equal(detectFormat('a.sng', SONGBEAMER), 'songbeamer');
  assert.equal(detectFormat('', SONGBEAMER), 'songbeamer');
  assert.equal(detectFormat('a.xml', EASYSLIDES), 'easyslides');
  assert.equal(detectFormat('a.xml', QUELEA), 'quelea');
  assert.equal(detectFormat('a.xml', VERSEVIEW), 'verseview');
  assert.equal(detectFormat('a.json', VIDEOSALM), 'videopsalm');
  assert.equal(detectFormat('a.vpc', VIDEOSALM), 'videopsalm');
  assert.equal(detectFormat('a.ssc', MEDIASHOUT), 'mediashout');
  // Existing formats keep their detection.
  assert.equal(detectFormat('a.md', '# x\n<br>y'), 'markdown');
  assert.equal(detectFormat('a.txt', '<h2>Chorus</h2>\n<p>sing</p>'), 'text');
  assert.equal(detectFormat('a.json', '{"presentation":{"groups":[]}}'), 'propresenter');
});

test('the song file and song library extension tables drive their regexes', () => {
  for (const ext of SONG_EXTENSIONS) assert.ok(SONG_FILE_RE.test(`a.${ext.toUpperCase()}`), ext);
  for (const ext of SONG_LIBRARY_EXTENSIONS) assert.ok(SONG_LIBRARY_RE.test(`a.${ext}`), ext);
  for (const ext of ['db', 'sps', 'sqlite']) assert.ok(SONG_DATABASE_RE.test(`a.${ext}`), ext);
  for (const name of ['a.mp4', 'a.txt.bak', 'noext']) assert.equal(SONG_FILE_RE.test(name), false, name);
  assert.equal(new Set(SONG_LIBRARY_EXTENSIONS).size, SONG_LIBRARY_EXTENSIONS.length);
});

test('ChordPro: directives name sections, chords stay in the body and are not shown', () => {
  assert.deepEqual(brief(CHORDPRO, 'a.cho'), ['Verse:Amazing grace/how sweet the sound', 'Chorus:Sing it']);
  const song = readSong(CHORDPRO, { filename: 'a.cho' });
  assert.equal(song.title, 'Amazing Grace');
  assert.ok(song.sections[0].body.includes('[G]Amazing grace'));
  assert.ok(isPlain('a.cho', CHORDPRO), 'ChordPro is edited as it is, chords included');
  // A repeated header line repeats its section; blank lines separate slides.
  const repeated = '{c: Chorus (x2)}\n[C]Sing\n';
  assert.deepEqual(brief(repeated, 'r.cho'), ['Chorus:Sing', 'Chorus:Sing']);
  assert.deepEqual(brief('first line\n\nsecond line\n', 's.cho'), [':first line', ':second line']);
});

test('SongBeamer: tags, language markers and VerseOrder', () => {
  assert.deepEqual(brief(SONGBEAMER, 'a.sng'), ['Verse 1:Nearer my God', 'Chorus:Sing', 'Verse 1:Nearer my God']);
  assert.equal(readSong(SONGBEAMER, { filename: 'a.sng' }).title, 'Nearer');
  const bilingual = `LangCount=2\nTitle=Two\n---\nVerse 1\nLine one\nLigne un\nLine two\nLigne deux\n`;
  assert.deepEqual(brief(bilingual, 'b.sng'), ['Verse 1:Line one/Ligne un/Line two/Ligne deux']);
});

test('EasySlides, Quelea, VerseVIEW and MediaShout XML give their titles and slides', () => {
  assert.equal(readSong(EASYSLIDES, { filename: 'a.xml' }).title, 'Easy Song');
  assert.deepEqual(brief(EASYSLIDES, 'a.xml'), ['Verse 1:Line one/Line two', 'Chorus:Refrain']);
  assert.equal(readSong(QUELEA, { filename: 'a.xml' }).title, 'Quelea Song');
  assert.deepEqual(brief(QUELEA, 'a.xml'), ['Verse 1:first line/second line', 'Chorus:refrain']);
  assert.equal(readSong(VERSEVIEW, { filename: 'a.xml' }).title, 'VerseVIEW Song');
  assert.deepEqual(brief(VERSEVIEW, 'a.xml'), [':one/two', ':three', ':four']);
  assert.equal(readSong(MEDIASHOUT, { filename: 'a.ssc' }).title, 'MS Song');
  assert.deepEqual(brief(MEDIASHOUT, 'a.ssc'), [':line one/line two', ':second slide']);
});

test('VideoPsalm: malformed JSON is repaired, <br> lines split and chords are not shown', () => {
  const song = readSong(VIDEOSALM, { filename: 'a.json' });
  assert.equal(song.title, 'My Song');
  assert.deepEqual(brief(VIDEOSALM, 'a.json'), ['Verse:Line A/Line B', 'Chorus:Amazing grace']);
  const messy = `{\n  Text: "Book",\n  Songs: [\n    {\n      Text: "Song",\n      Style: { Body: { Font: "Arial" }, Background: { Color: "black" } },\n      Verses: [{ Text: "One\\nTwo<br>Three" }],\n      Sequence: "V"\n    }\n  ]\n}`;
  assert.deepEqual(brief(messy, 'b.vpc'), ['Verse:One/Two/Three']);
});

test('editing a song in each new format changes its words and keeps its file', () => {
  assert.equal(edit(CHORDPRO, 'a.cho', (t) => t), CHORDPRO);
  assert.match(edit(CHORDPRO, 'a.cho', (t) => t.replace('how sweet', 'HOW SWEET')), /\{title: Amazing Grace\}[\s\S]*HOW SWEET/);

  assert.equal(edit(SONGBEAMER, 'a.sng', (t) => t), SONGBEAMER);
  const sng = edit(SONGBEAMER, 'a.sng', (t) => t.replace('Nearer my God', 'Nearer my GOD'));
  assert.match(sng, /#Title=Nearer/);
  assert.match(sng, /#Author=Me/);
  assert.deepEqual(brief(sng, 'a.sng'), ['Verse 1:Nearer my GOD', 'Chorus:Sing', 'Verse 1:Nearer my GOD']);

  assert.match(edit(EASYSLIDES, 'a.xml', (t) => t.replace('Line one', 'LINE ONE')), /<Title1>Easy Song<\/Title1>[\s\S]*LINE ONE/);
  assert.match(edit(QUELEA, 'a.xml', (t) => t.replace('second line', 'SECOND LINE')), /<title>Quelea Song<\/title>[\s\S]*SECOND LINE/);
  assert.match(edit(VERSEVIEW, 'a.xml', (t) => t.replace('two', 'TWO')), /<name>VerseVIEW Song<\/name>[\s\S]*TWO<slide>three/);
  assert.match(edit(MEDIASHOUT, 'a.ssc', (t) => t.replace('second slide', 'SECOND SLIDE')), /<Title>MS Song<\/Title>[\s\S]*SECOND SLIDE/);
  const vp = edit(VIDEOSALM, 'a.json', (t) => t.replace('Line B', 'LINE B'));
  assert.equal(readSong(vp, { filename: 'a.json' }).title, 'My Song');
  assert.deepEqual(brief(vp, 'a.json'), ['Verse:Line A/LINE B', 'Chorus:Amazing grace']);

  // Verses added and removed also round-trip.
  for (const [raw, name] of [[SONGBEAMER, 'a.sng'], [EASYSLIDES, 'a.xml'], [QUELEA, 'a.xml'], [VERSEVIEW, 'a.xml'], [VIDEOSALM, 'a.json'], [MEDIASHOUT, 'a.ssc']]) {
    const out = edit(raw, name, (t) => `${t}\n[Bridge]\nnew words\n`);
    assert.deepEqual(verses(out, name).at(-1).text, 'new words', name);
  }
});

test('a new title goes into files that hold one', () => {
  const titled = (raw, filename, stem = 'Old') => retitleSong(raw, 'Nové <víno> & R/B?', { stem, filename });
  for (const [raw, filename] of [
    [CHORDPRO, 'a.cho'],
    [SONGBEAMER, 'a.sng'],
    [EASYSLIDES, 'a.xml'],
    [QUELEA, 'a.xml'],
    [VERSEVIEW, 'a.xml'],
    [VIDEOSALM, 'a.json'],
    [MEDIASHOUT, 'a.ssc'],
  ]) {
    const out = titled(raw, filename);
    assert.equal(readSong(out.raw, { filename }).title, 'Nové <víno> & R/B?', filename);
    assert.equal(out.stem, 'Nové _víno_ & R_B_');
  }
  for (const [filename, format] of [['a.cho', 'chordpro'], ['a.sng', 'songbeamer'], ['a.vpc', 'videopsalm'], ['a.ssc', 'mediashout']]) {
    assert.equal(detectFormat(filename, emptySong(filename, 'Nové')), format, filename);
    assert.equal(readSong(emptySong(filename, 'Nové'), { filename }).title, 'Nové', filename);
  }
});
