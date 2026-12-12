import assert from 'node:assert/strict';
import test from 'node:test';
import { addressKind, isValidAddress, normalizeAction, normalizeAddress, normalizeList, opOf } from '../address.js';


test('normalizeAddress: a dotted address from before becomes the wire key under kv/', () => {
  assert.equal(normalizeAddress('lyrics.song'), 'kv/lyrics/song');
  assert.equal(normalizeAddress('lyrics.index'), 'kv/lyrics/index');
  assert.equal(normalizeAddress('media.media.live'), 'kv/media/media/live');
});

test('normalizeAddress: > becomes the multi-chunk wildcard, * stays one chunk', () => {
  assert.equal(normalizeAddress('lyrics.>'), 'kv/lyrics/**');
  assert.equal(normalizeAddress('>'), 'kv/**');
  assert.equal(normalizeAddress('media.*.live'), 'kv/media/*/live');
  assert.equal(normalizeAddress('bible.*'), 'kv/bible/*');
});

test('normalizeAddress: the field path after # stays dotted', () => {
  assert.equal(normalizeAddress('ograf.src.data#playlist.items.0'), 'kv/ograf/src/data#playlist.items.0');
  assert.equal(normalizeAddress('media.*.live#title.text'), 'kv/media/*/live#title.text');
});

test('normalizeAddress: a $bus. key loses its sugar', () => {
  assert.equal(normalizeAddress('$bus.event.lyrics.renamed'), 'event/lyrics/renamed');
  assert.equal(normalizeAddress('$bus.lyrics.>'), 'lyrics/**');
});

test('normalizeAddress: a $command. id becomes the command key (its id keeps the dots after the first)', () => {
  assert.equal(normalizeAddress('$command.lyrics.clear'), 'command/lyrics/clear');
  assert.equal(normalizeAddress('$command.rundown.go'), 'command/rundown/go');
});

test('normalizeAddress: an address already in the wire form comes back as it is', () => {
  assert.equal(normalizeAddress('kv/lyrics/song'), 'kv/lyrics/song');
  assert.equal(normalizeAddress('kv/lyrics/**'), 'kv/lyrics/**');
  assert.equal(normalizeAddress('command/lyrics/clear'), 'command/lyrics/clear');
});

test('normalizeAction: a legacy action becomes { op, key, value }; a command is a get', () => {
  assert.deepEqual(normalizeAction({ address: 'lyrics.song', value: 'a.txt' }), { op: 'set', key: 'kv/lyrics/song', value: 'a.txt' });
  assert.deepEqual(normalizeAction({ address: '$bus.event.x', value: 1 }), { op: 'put', key: 'event/x', value: 1 });
  assert.deepEqual(normalizeAction({ address: '$command.lyrics.clear' }), { op: 'get', key: 'command/lyrics/clear' });
  assert.deepEqual(normalizeAction({ address: 'command/lyrics/clear', value: 2 }), { op: 'get', key: 'command/lyrics/clear', value: 2 });
});

test('normalizeAction: a current action is unchanged, and converting twice gives the same action', () => {
  const cur = { op: 'delete', key: 'kv/lyrics/song', value: null };
  assert.equal(normalizeAction(cur), cur);
  for (const a of [{ address: 'lyrics.song' }, { address: '$bus.event/x' }, { address: '$command.lyrics.clear' }]) {
    const once = normalizeAction(a);
    assert.deepEqual(normalizeAction(once), once);
  }
});

test('normalizeList: every cue action is normalized and the input record is not changed', () => {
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
  assert.deepEqual(out.items[0].actions, [{ op: 'set', key: 'kv/lyrics/song', value: 'a.txt' }, { op: 'set', key: 'kv/lyrics/index', value: 0 }]);
  assert.deepEqual(out.items[1].actions, [{ op: 'get', key: 'command/lyrics/clear' }, { op: 'put', key: 'event/x', value: 1 }]);
  assert.deepEqual(out.items[2].actions, [{ op: 'put', key: '' }]);
  // A file from before one writer per key says `put` for a parameter: it reads as `set`.
  assert.deepEqual(normalizeAction({ op: 'put', key: 'kv/lyrics/index', value: 1 }), { op: 'set', key: 'kv/lyrics/index', value: 1 });
  assert.deepEqual(normalizeAction({ op: 'put', key: 'event/x', value: 1 }), { op: 'put', key: 'event/x', value: 1 });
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

test('addressKind: a note, a stored parameter, a command or a bus address', () => {
  assert.equal(addressKind(''), 'note');
  assert.equal(addressKind('   '), 'note');
  assert.equal(addressKind(undefined), 'note');
  assert.equal(addressKind('kv/lyrics/song'), 'param');
  assert.equal(addressKind('command/lyrics/clear'), 'command');
  assert.equal(addressKind('event/x'), 'bus');
});

test('opOf: a parameter is a set, a command a get, a bus key a put', () => {
  assert.equal(opOf('command/lyrics/clear'), 'get');
  assert.equal(opOf('kv/lyrics/song'), 'set');
  assert.equal(opOf('event/x'), 'put');
});

test('isValidAddress: a complete key; wildcards, fields and blanks are not addresses', () => {
  for (const a of ['kv/lyrics/song', 'kv/bible/ref', 'kv/lyrics/index', 'command/lyrics/clear', 'command/rundown/go', 'event/lyrics/renamed']) {
    assert.equal(isValidAddress(a), true, a);
  }
  for (const a of ['', '   ', undefined, '$command.lyrics.clear', '$bus.event/x', 'lyrics/**', 'kv/media/*/live', 'kv/lyrics/song#title', 'kv/lyrics/has space', 'kv/lyrics/x$']) {
    assert.equal(isValidAddress(a), false, String(a));
  }
});

test('isValidAddress: a normalized legacy address is a valid address', () => {
  for (const a of ['lyrics.song', 'lyrics.index', '$bus.event.lyrics.renamed', '$command.lyrics.clear']) {
    assert.equal(isValidAddress(normalizeAction({ address: a }).key), true, a);
  }
});
