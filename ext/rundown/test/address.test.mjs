import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidKey } from '../../../public/keyexpr.js';
import { addressKind, makeAddressCheck, normalizeAddress, normalizeList, targetOf } from '../address.js';

const isValidAddress = makeAddressCheck(isValidKey);

test('normalizeAddress: a dotted address from before becomes the slash key', () => {
  assert.equal(normalizeAddress('lyrics.song'), 'lyrics/song');
  assert.equal(normalizeAddress('lyrics.index'), 'lyrics/index');
  assert.equal(normalizeAddress('media.media.live'), 'media/media/live');
});

test('normalizeAddress: > becomes the multi-chunk wildcard, * stays one chunk', () => {
  assert.equal(normalizeAddress('lyrics.>'), 'lyrics/**');
  assert.equal(normalizeAddress('>'), '**');
  assert.equal(normalizeAddress('media.*.live'), 'media/*/live');
  assert.equal(normalizeAddress('bible.*'), 'bible/*');
});

test('normalizeAddress: the field path after # stays dotted', () => {
  assert.equal(normalizeAddress('ograf.src.data#playlist.items.0'), 'ograf/src/data#playlist.items.0');
  assert.equal(normalizeAddress('media.*.live#title.text'), 'media/*/live#title.text');
});

test('normalizeAddress: a $bus. key converts and the prefix stays', () => {
  assert.equal(normalizeAddress('$bus.event.lyrics.renamed'), '$bus.event/lyrics/renamed');
  assert.equal(normalizeAddress('$bus.lyrics.>'), '$bus.lyrics/**');
});

test('normalizeAddress: a $command. id stays dotted', () => {
  assert.equal(normalizeAddress('$command.lyrics.clear'), '$command.lyrics.clear');
  assert.equal(normalizeAddress('$command.rundown.go'), '$command.rundown.go');
});

test('normalizeAddress: an address already in the slash form comes back as it is', () => {
  assert.equal(normalizeAddress('lyrics/song'), 'lyrics/song');
  assert.equal(normalizeAddress('lyrics/**'), 'lyrics/**');
  assert.equal(normalizeAddress('$bus.event/lyrics/renamed'), '$bus.event/lyrics/renamed');
});

test('normalizeAddress: converting twice gives the same address', () => {
  for (const a of ['lyrics.song', 'lyrics.>', 'media.*.live#title.text', '$bus.event.x.y', '$command.lyrics.clear', 'bible/ref']) {
    const once = normalizeAddress(a);
    assert.equal(normalizeAddress(once), once, a);
  }
});

test('normalizeAddress: anything that is not a string comes back as it is', () => {
  assert.equal(normalizeAddress(undefined), undefined);
  assert.equal(normalizeAddress(null), null);
  assert.equal(normalizeAddress(3), 3);
  assert.equal(normalizeAddress(''), '');
});

test('normalizeList: every cue action address is normalized and the input record is not changed', () => {
  const rec = {
    id: 'set',
    name: 'Set',
    loop: true,
    items: [
      { id: 'c-1', title: 'Amazing', actions: [{ address: 'lyrics.song', value: 'a.txt' }, { address: 'lyrics.index', value: 0 }] },
      { id: 'c-2', actions: [{ address: '$command.lyrics.clear' }, { address: '$bus.event.x', value: 1 }] },
      { id: 'c-3', actions: [{ address: '' }] },
    ],
  };
  const out = normalizeList(rec);
  assert.deepEqual(out.items[0].actions, [{ address: 'lyrics/song', value: 'a.txt' }, { address: 'lyrics/index', value: 0 }]);
  assert.deepEqual(out.items[1].actions, [{ address: '$command.lyrics.clear' }, { address: '$bus.event/x', value: 1 }]);
  assert.deepEqual(out.items[2].actions, [{ address: '' }]);
  assert.equal(out.id, 'set');
  assert.equal(out.name, 'Set');
  assert.equal(out.loop, true);
  assert.equal(out.items[0].title, 'Amazing');
  assert.equal(rec.items[0].actions[0].address, 'lyrics.song', 'the input record keeps its dotted address');
});

test('normalizeList: anything that is not a record with items comes back as it is', () => {
  assert.equal(normalizeList(null), null);
  assert.equal(normalizeList(undefined), undefined);
  assert.equal(normalizeList('rundown'), 'rundown');
  const noItems = { id: 'x' };
  assert.equal(normalizeList(noItems), noItems);
});

test('normalizeList: cues and actions without a string address are kept as they are', () => {
  const rec = { id: 'x', items: [{ id: 'n' }, { id: 'm', actions: [{ value: 1 }, null, { address: 4 }] }] };
  assert.deepEqual(normalizeList(rec), rec);
});

test('addressKind: a note, a parameter, a command or a bus address', () => {
  assert.equal(addressKind(''), 'note');
  assert.equal(addressKind('   '), 'note');
  assert.equal(addressKind(undefined), 'note');
  assert.equal(addressKind('lyrics/song'), 'param');
  assert.equal(addressKind('$command.lyrics.clear'), 'command');
  assert.equal(addressKind('$bus.event/x'), 'bus');
});

test('targetOf: a parameter is its key, a bus address its key, a command its wire key', () => {
  assert.equal(targetOf('bible/ref'), 'bible/ref');
  assert.equal(targetOf('  lyrics/song  '), 'lyrics/song');
  assert.equal(targetOf('$bus.event/lyrics/renamed'), 'event/lyrics/renamed');
  assert.equal(targetOf('$command.lyrics.clear'), 'command/lyrics/clear');
  assert.equal(targetOf('$command.rundown.go'), 'command/rundown/go');
  assert.equal(targetOf(undefined), '');
});

test('isValidAddress: a parameter, a command <ext>.<id> or a bus key; wildcards, fields and blanks are not addresses', () => {
  for (const a of ['lyrics/song', 'bible/ref', 'lyrics/index', '$command.lyrics.clear', '$command.rundown.go', '$bus.event/lyrics/renamed']) {
    assert.equal(isValidAddress(a), true, a);
  }
  for (const a of ['', '   ', undefined, '$command.lyrics', '$command.lyrics.a.b', '$command.', '$bus.', '$bus.lyrics/*', '$bus.lyrics/**', 'lyrics/**', 'media/*/live', 'lyrics/song#title', 'lyrics/has space', 'lyrics/x$']) {
    assert.equal(isValidAddress(a), false, String(a));
  }
});

test('isValidAddress: a normalized legacy address is a valid address', () => {
  for (const a of ['lyrics.song', 'lyrics.index', '$bus.event.lyrics.renamed', '$command.lyrics.clear']) {
    assert.equal(isValidAddress(normalizeAddress(a)), true, a);
  }
});
