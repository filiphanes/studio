import assert from 'node:assert/strict';
import test from 'node:test';
import { addressKind, makeAddressCheck, targetOf } from '../ext/rundown/address.js';
import { effectsOf, FORMAT, mapSubject, migrateEffect, migrateList } from '../ext/rundown/migrate.js';
import { isValidSubject } from '../public/subject.js';

const isValidAddress = makeAddressCheck(isValidSubject);

test('the address grammar: parameter, action, bus', () => {
  assert.equal(addressKind('lyrics.index'), 'param');
  assert.equal(addressKind('$action.lyrics.next'), 'action');
  assert.equal(addressKind('$bus.probe.x'), 'bus');
  assert.equal(addressKind('  '), 'note');
  assert.equal(targetOf('$action.lyrics.next'), 'action.lyrics.next');
  assert.equal(targetOf('$bus.probe.x'), 'probe.x');
  assert.equal(targetOf('media.main.file'), 'media.main.file');
  assert.ok(isValidAddress('dmx.main.ch.3'));
  assert.ok(isValidAddress('$action.dmx.blackout'));
  assert.ok(!isValidAddress('$action.dmx'), 'an action needs <ext>.<id>');
  assert.ok(!isValidAddress('bad subject'));
  assert.ok(!isValidAddress('lyrics.*'), 'a parameter write needs a concrete key');
  assert.ok(!isValidAddress(''));
});

test('legacy presenter commands become parameters and actions', () => {
  assert.deepEqual(mapSubject('lyrics.cmd.load', { path: 'songs/a.txt', go: 0 }), [
    { address: 'lyrics.song', value: 'songs/a.txt' },
    { address: 'lyrics.index', value: 0 },
  ]);
  assert.deepEqual(mapSubject('lyrics.cmd.load', 'songs/a.txt'), [{ address: 'lyrics.song', value: 'songs/a.txt' }]);
  assert.deepEqual(mapSubject('lyrics.cmd.load', { path: 'songs/a.txt', go: null }), [{ address: 'lyrics.song', value: 'songs/a.txt' }], 'go: null loads only');
  assert.deepEqual(mapSubject('lyrics.cmd.go', 3), [{ address: 'lyrics.index', value: 3 }]);
  assert.deepEqual(mapSubject('lyrics.cmd.next'), [{ address: '$action.lyrics.next' }]);
  assert.deepEqual(mapSubject('lyrics.cmd.blank', true), [{ address: 'lyrics.blank', value: true }]);
  assert.deepEqual(mapSubject('lyrics.cmd.blank'), [{ address: '$action.lyrics.blank' }], 'no payload toggles');
  assert.deepEqual(mapSubject('bible.cmd.ref', { q: 'Jn 3,16', t: 'kjv', t2: 'seb' }), [
    { address: 'bible.translation', value: 'kjv' },
    { address: 'bible.translation2', value: 'seb' },
    { address: 'bible.ref', value: 'Jn 3,16' },
  ]);
  assert.deepEqual(mapSubject('bible.cmd.ref', 'Ž 23'), [{ address: 'bible.ref', value: 'Ž 23' }]);
  assert.deepEqual(mapSubject('bible.cmd.translation', { t: 'kjv', t2: null }), [
    { address: 'bible.translation', value: 'kjv' },
    { address: 'bible.translation2', value: null },
  ]);
  assert.deepEqual(mapSubject('bible.cmd.clear'), [{ address: '$action.bible.clear' }]);
});

test('legacy media, DMX and OGraf commands become parameters and actions', () => {
  assert.deepEqual(mapSubject('media.main.cmd.go', { file: '/files/ograf/media/a.mp4', title: 'A' }), [{ address: 'media.main.file', value: '/files/ograf/media/a.mp4' }]);
  assert.deepEqual(mapSubject('media.main.cmd.go', '/x.mp4'), [{ address: 'media.main.file', value: '/x.mp4' }]);
  assert.deepEqual(mapSubject('media.main.cmd.pause'), [{ address: 'media.main.paused', value: true }]);
  assert.deepEqual(mapSubject('media.main.cmd.play'), [{ address: 'media.main.paused', value: false }]);
  assert.deepEqual(mapSubject('media.main.cmd.stop'), [{ address: 'media.main.blank', value: true }]);
  assert.deepEqual(mapSubject('media.main.cmd.restart'), [{ address: '$action.media.restart', value: { channel: 'main' } }]);
  assert.deepEqual(mapSubject('media.main.cmd.seek', 12.5), [{ address: 'media.main.position', value: 12.5 }]);
  assert.deepEqual(mapSubject('media.main.cmd.volume', 80), [{ address: 'media.main.volume', value: 80 }]);
  assert.deepEqual(mapSubject('media.main.cmd.trim', { start: 2, end: 9 }), [
    { address: 'media.main.in', value: 2 },
    { address: 'media.main.out', value: 9 },
  ]);
  assert.deepEqual(mapSubject('dmx.fader.3', 0.8), [{ address: 'dmx.main.ch.3', value: 0.8 }]);
  assert.deepEqual(mapSubject('dmx.master', 0.5), [{ address: 'dmx.main.master', value: 0.5 }]);
  assert.deepEqual(mapSubject('dmx.blackout', true), [{ address: 'dmx.blackout', value: true }]);
  assert.deepEqual(mapSubject('dmx.blackout'), [{ address: '$action.dmx.blackout' }]);
  assert.deepEqual(mapSubject('dmx.full'), [{ address: '$action.dmx.full' }]);
  assert.deepEqual(mapSubject('ograf.cmd.play', { graphic: 'breaking-news', layer: 3, data: { label: 'ALERT', headline: 'Hi' } }), [
    { address: 'ograf.main.breaking-news.graphic', value: 'breaking-news' },
    { address: 'ograf.main.breaking-news.layer', value: 3 },
    { address: 'ograf.main.breaking-news.data.label', value: 'ALERT' },
    { address: 'ograf.main.breaking-news.data.headline', value: 'Hi' },
    { address: 'ograf.main.breaking-news.playing', value: true },
  ]);
  assert.deepEqual(mapSubject('ograf.cmd.play', { renderer: 'stage', graphic: 'text', key: 'lower', data: {} }), [
    { address: 'ograf.stage.lower.graphic', value: 'text' },
    { address: 'ograf.stage.lower.playing', value: true },
  ]);
  assert.equal(mapSubject('ograf.cmd.play', 'Lower Third 2')[0].address, 'ograf.main.lower-third-2.graphic', 'the key is the slug of the graphic id');
  assert.deepEqual(mapSubject('ograf.cmd.stop', 'lower'), [{ address: 'ograf.main.lower.playing', value: false }]);
  assert.deepEqual(mapSubject('ograf.cmd.stop', { renderer: 'stage', key: 'lower' }), [{ address: 'ograf.stage.lower.playing', value: false }]);
  assert.deepEqual(mapSubject('ograf.cmd.stopAll'), [{ address: '$action.ograf.stopAll' }]);
  assert.deepEqual(mapSubject('rundown.cmd.jump', 'c-1'), [{ address: 'rundown.cue', value: 'c-1' }]);
  assert.deepEqual(mapSubject('probe.x', 1), [{ address: '$bus.probe.x', value: 1 }], 'any other subject stays a publish');
  assert.deepEqual(mapSubject('probe.y'), [{ address: '$bus.probe.y' }]);
});

test('legacy effect forms: { subject }, { key }, $KV addresses, plain addresses', () => {
  assert.deepEqual(migrateEffect({ key: 'rundown.probe', value: 'x' }), [{ address: 'rundown.probe', value: 'x' }]);
  assert.deepEqual(migrateEffect({ address: '$KV.studio.config.a.b', value: 2 }), [{ address: 'config.a.b', value: 2 }]);
  assert.deepEqual(migrateEffect({ address: '$KV.studio.config.a' }), [{ address: 'config.a', value: null }]);
  assert.deepEqual(migrateEffect({ subject: 'probe.a', value: 1 }), [{ address: '$bus.probe.a', value: 1 }]);
  assert.deepEqual(migrateEffect({ address: 'dmx.fader.1', value: 0 }), [{ address: 'dmx.main.ch.1', value: 0 }]);
  assert.deepEqual(migrateEffect({ address: '$action.x.y' }), [{ address: '$action.x.y' }]);
  assert.deepEqual(migrateEffect({ address: '', value: null }), [{ address: '', value: null }], 'an effect being written stays');
  assert.deepEqual(migrateEffect(null), []);
});

test('migrateList converts once and leaves the input untouched', () => {
  const old = {
    id: 'show',
    name: 'Show',
    items: [
      { id: 'a', title: 'Song', effects: [{ subject: 'lyrics.cmd.load', value: { path: 's.txt', go: 0 } }], continue: 'follow', postWait: 100 },
      { id: 'b', title: 'Note', effects: [] },
    ],
  };
  const copy = structuredClone(old);
  const { list, changed } = migrateList(old);
  assert.equal(changed, true);
  assert.deepEqual(old, copy, 'the input is not modified');
  assert.equal(list.format, FORMAT);
  assert.deepEqual(list.items[0], {
    id: 'a',
    title: 'Song',
    continue: 'follow',
    postWait: 100,
    effects: [
      { address: 'lyrics.song', value: 's.txt' },
      { address: 'lyrics.index', value: 0 },
    ],
  });
  assert.deepEqual(list.items[1].effects, []);
  assert.deepEqual(migrateList(list), { list, changed: false }, 'a converted list is left alone');
  // A list in the current grammar is fired as it is; an older one is read through the conversion.
  assert.deepEqual(effectsOf(list, { effects: [{ address: 'probe.x', value: 1 }] }), [{ address: 'probe.x', value: 1 }]);
  assert.deepEqual(effectsOf(old, { effects: [{ address: 'probe.x', value: 1 }] }), [{ address: '$bus.probe.x', value: 1 }]);
});
