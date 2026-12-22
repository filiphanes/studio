import assert from 'node:assert/strict';
import test from 'node:test';
import { actionOwner, addressKind, isValidAddress, normalizeAction, normalizeAddress, normalizeList, opOf } from '../address.js';


test('normalizeAddress: a dotted address from before becomes its slash key', () => {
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

test('normalizeAddress: a $bus. key loses its sugar', () => {
  assert.equal(normalizeAddress('$bus.event.lyrics.renamed'), 'event/lyrics/renamed');
  assert.equal(normalizeAddress('$bus.lyrics.>'), 'lyrics/**');
});

test('normalizeAddress: a $command. id becomes the command key (its id keeps the dots after the first)', () => {
  assert.equal(normalizeAddress('$command.lyrics.clear'), 'lyrics/@command/clear');
  assert.equal(normalizeAddress('$command.rundown.go'), 'rundown/@command/go');
});

test('normalizeAddress: an address already in the wire form comes back as it is', () => {
  assert.equal(normalizeAddress('lyrics/song'), 'lyrics/song');
  assert.equal(normalizeAddress('lyrics/**'), 'lyrics/**');
  assert.equal(normalizeAddress('lyrics/@command/clear'), 'lyrics/@command/clear');
  assert.equal(normalizeAddress('media/main/file.mp4'), 'media/main/file.mp4', 'a dot in a slash key is no legacy separator');
});

test('a state key from before keys lost their kv/ prefix reads as the key itself', () => {
  assert.equal(normalizeAddress('kv/lyrics/song'), 'lyrics/song');
  assert.equal(normalizeAddress('kv/lyrics/**'), 'lyrics/**');
  assert.deepEqual(normalizeAction({ op: 'set', key: 'kv/bible/ref', value: 'ps 23' }), { op: 'set', key: 'bible/ref', value: 'ps 23' });
  assert.deepEqual(normalizeAction({ op: 'put', key: 'kv/lyrics/index', value: 1 }), { op: 'set', key: 'lyrics/index', value: 1 });
  assert.deepEqual(normalizeAction({ op: 'delete', key: 'kv/lyrics/song' }), { op: 'delete', key: 'lyrics/song' });
});

test('a command key from before commands moved under @ reads as the current one', () => {
  assert.equal(normalizeAddress('command/lyrics/clear'), 'lyrics/@command/clear');
  assert.deepEqual(normalizeAction({ op: 'get', key: 'command/rundown/go' }), { op: 'get', key: 'rundown/@command/go' });
  const cur = { op: 'get', key: 'rundown/@command/go' };
  assert.equal(normalizeAction(cur), cur);
});

test('normalizeAction: a legacy action becomes { op, key, value }; a command is a get', () => {
  assert.deepEqual(normalizeAction({ address: 'lyrics.song', value: 'a.txt' }), { op: 'set', key: 'lyrics/song', value: 'a.txt' });
  assert.deepEqual(normalizeAction({ address: '$bus.event.x', value: 1 }), { op: 'put', key: 'event/x', value: 1 });
  assert.deepEqual(normalizeAction({ address: '$command.lyrics.clear' }), { op: 'get', key: 'lyrics/@command/clear' });
  assert.deepEqual(normalizeAction({ address: 'command/lyrics/clear', value: 2 }), { op: 'get', key: 'lyrics/@command/clear', value: 2 });
});

test('normalizeAction: a current action is unchanged, and converting twice gives the same action', () => {
  const cur = { op: 'delete', key: 'lyrics/song', value: null };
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
  assert.deepEqual(out.items[0].actions, [{ op: 'set', key: 'lyrics/song', value: 'a.txt' }, { op: 'set', key: 'lyrics/index', value: 0 }]);
  assert.deepEqual(out.items[1].actions, [{ op: 'get', key: 'lyrics/@command/clear' }, { op: 'put', key: 'event/x', value: 1 }]);
  assert.deepEqual(out.items[2].actions, [{ op: 'put', key: '' }]);
  // A file from before one writer per key says `put` for a parameter: it reads as `set`.
  assert.deepEqual(normalizeAction({ op: 'put', key: 'lyrics/index', value: 1 }), { op: 'set', key: 'lyrics/index', value: 1 });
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
  assert.equal(addressKind('lyrics/song'), 'param');
  assert.equal(addressKind('lyrics/@command/clear'), 'command');
  assert.equal(addressKind('event/x'), 'bus');
  assert.equal(addressKind('playout/main/@meter'), 'bus');
  assert.equal(addressKind('lyrics/song'), 'param');
});

test('opOf: a parameter is a set, a command a get, a bus key a put', () => {
  assert.equal(opOf('lyrics/@command/clear'), 'get');
  assert.equal(opOf('lyrics/song'), 'set');
  assert.equal(opOf('event/x'), 'put');
});

test('isValidAddress: a complete key; wildcards, fields and blanks are not addresses', () => {
  for (const a of ['lyrics/song', 'bible/ref', 'lyrics/index', 'lyrics/@command/clear', 'rundown/@command/go', 'event/lyrics/renamed']) {
    assert.equal(isValidAddress(a), true, a);
  }
  for (const a of ['', '   ', undefined, '$command.lyrics.clear', '$bus.event/x', 'lyrics/**', 'media/*/live', 'lyrics/song#title', 'lyrics/has space', 'lyrics/x$']) {
    assert.equal(isValidAddress(a), false, String(a));
  }
});

test('isValidAddress: a normalized legacy address is a valid address', () => {
  for (const a of ['lyrics.song', 'lyrics.index', '$bus.event.lyrics.renamed', '$command.lyrics.clear']) {
    assert.equal(isValidAddress(normalizeAction({ address: a }).key), true, a);
  }
});

test('actionOwner: the extension that carries out an action, whatever the action is', () => {
  const owners = {
    'lyrics/song': 'lyrics',
    'lyrics/@command/clear': 'lyrics',
    'playout/main/@meter': 'playout',
    'channel/media/main': 'media',
    'set/lyrics/index': 'lyrics',
    'event/probe/x': 'event',
    'layout/worship': 'layout',
    'channel/x': 'channel',
  };
  for (const [key, owner] of Object.entries(owners)) assert.equal(actionOwner(key), owner, key);
});
