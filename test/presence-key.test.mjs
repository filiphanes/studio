/** Presence token keys (public/presence.js): any display name makes a valid Zenoh key and reads back unchanged. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidKey } from '../public/keyexpr.js';
import { parsePresenceKey, presenceKey } from '../public/presence.js';

test('any display name makes a valid presence key and parses back', () => {
  for (const name of ['Ann', 'Ann *', '**', 'a/b', 'what? #1 $5', "O'Brien (FOH) ~ !", 'Žofia Čierna', '']) {
    const key = presenceKey('worship', 'c1', name);
    assert.ok(isValidKey(key), `${JSON.stringify(name)} → ${key}`);
    assert.deepEqual(parsePresenceKey(key), { layout: 'worship', id: 'c1', name });
  }
});
