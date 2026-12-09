/**
 * A service instance is the client session's Zenoh ID (public/services.js sessionZid): the native session
 * answers info() synchronously, another session's may return a promise, and a session without one keeps a random id.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionZid } from '../public/services.js';

const zid = { toString: () => 'a1b2c3d4' };

test('the service instance is the session Zenoh ID, sync or async', async () => {
  assert.equal(await sessionZid({ info: () => ({ zid: () => zid }) }), 'a1b2c3d4'); // native
  assert.equal(await sessionZid({ info: async () => ({ zid: () => zid }) }), 'a1b2c3d4'); // an async info()
});

test('a session without an id falls back to a random one', async () => {
  assert.match(await sessionZid({}), /^[0-9a-f]{16}$/);
  assert.match(await sessionZid(null), /^[0-9a-f]{16}$/);
});
