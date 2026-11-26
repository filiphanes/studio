import assert from 'node:assert/strict';
import test from 'node:test';
import { idFrom } from '../public/subject.js';
import { slugify, uniqueKey } from '../ext/ograf/keys.js';

test('layer keys are stable slugs, never pure numbers', () => {
  assert.equal(slugify('Texty'), 'texty');
  assert.equal(slugify('Lead  vocals!'), 'lead-vocals');
  assert.equal(slugify('Živý text'), 'zivy-text');
  assert.equal(slugify('2024'), 'layer-2024');
  assert.equal(slugify('---'), 'layer');
});

test('duplicate names get a numbered key', () => {
  assert.equal(uniqueKey('Texty', []), 'texty');
  assert.equal(uniqueKey('Texty', ['texty']), 'texty-2');
  assert.equal(uniqueKey('Texty', ['texty', 'texty-2']), 'texty-3');
});

test('idFrom is the one name-to-id helper: slug, fallback, numeric prefix, duplicates', () => {
  assert.equal(idFrom('Lead  vocals!'), 'lead-vocals');
  assert.equal(idFrom('Živý text'), 'zivy-text');
  assert.equal(idFrom('---', [], { fallback: 'window' }), 'window');
  assert.equal(idFrom('2024', [], { numericPrefix: 'layer' }), 'layer-2024');
  assert.equal(idFrom('Texty', ['texty']), 'texty-2');
  assert.equal(idFrom('Texty', ['texty', 'texty-2']), 'texty-3');
  assert.equal(idFrom('a very long name', [], { max: 6 }), 'a-very');
});

test('source links are KV key strings: "<key>" or "<key>#<path>"', async () => {
  const { assembleRenderer, formatLink, linkKey, liveChannelOfLink, mediaChannelOfLink, parseLink, resolveLink } = await import('../ext/ograf/state.js');
  assert.deepEqual(parseLink('lyrics.live#text'), { key: 'lyrics.live', path: 'text' });
  assert.deepEqual(parseLink('dmx.main.master'), { key: 'dmx.main.master', path: '' });
  assert.deepEqual(parseLink('probe.rec#a.b'), { key: 'probe.rec', path: 'a.b' });
  for (const bad of ['', 'a b', 'lyrics..live', '#text', 'lyrics.live#', 'lyrics.live#a..b', { presenter: 'lyrics' }, null]) assert.equal(parseLink(bad), null, JSON.stringify(bad));
  assert.equal(formatLink('bible.live', 'ref'), 'bible.live#ref');
  assert.equal(formatLink('dmx.main.master'), 'dmx.main.master');
  assert.equal(resolveLink({ a: { b: [1, 2] } }, 'a.b.1'), 2);
  assert.equal(resolveLink({ a: 1 }, 'a.b'), undefined);
  assert.equal(resolveLink(5, ''), 5);
  assert.equal(mediaChannelOfLink('media.program.live#file'), 'program');
  assert.equal(mediaChannelOfLink('lyrics.live#text'), null);
  // The extension id is not part of the rule: any channel's live record is a timed transport.
  assert.equal(liveChannelOfLink('stage.audio.live#file'), 'audio');
  assert.equal(liveChannelOfLink('lyrics.live#text'), null);
  assert.equal(linkKey('main', 'texty', '$visible'), 'ograf.main.texty.link.=24visible');
  // Only well-formed link strings are assembled.
  const st = assembleRenderer('main', new Map([
    ['ograf.main.s.link.text', 'lyrics.live#text'],
    ['ograf.main.s.link.=24visible', 'lyrics.live#visible'],
    ['ograf.main.s.link.bad', { presenter: 'lyrics', value: 'text' }],
  ]), { name: 'Main' });
  assert.deepEqual(st.links, { s: { text: 'lyrics.live#text', $visible: 'lyrics.live#visible' } });
});
