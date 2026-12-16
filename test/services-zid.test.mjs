/**
 * A service instance is the client session's Zenoh ID (public/services.js sessionZid), which the native session
 * answers synchronously.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionZid } from '../public/services.js';

test('the service instance is the session Zenoh ID', () => {
  assert.equal(sessionZid({ info: () => ({ zid: () => ({ toString: () => 'a1b2c3d4' }) }) }), 'a1b2c3d4');
});
