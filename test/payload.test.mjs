/** Payloads: what each kind of value and encoding becomes on the bus and back, also from another Zenoh client. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BYTES_ENCODING, JSON_ENCODING, decode, decodeSample, encodeJSON, encodePayload, mediaType } from '../public/payload.js';

const bytes = (s) => new TextEncoder().encode(s);

test('a value comes back as it went; bytes stay bytes, nothing is null', () => {
  for (const value of [0, false, '', 'Žalm “23” 🎵', [1, null], { a: { b: [] } }, 1.5e-7]) {
    const { data, encoding } = encodePayload(value);
    assert.deepEqual(decode(data, encoding), value);
  }
  for (const none of [null, undefined]) assert.equal(decode(encodePayload(none).data, JSON_ENCODING), null);
  const raw = new Uint8Array([0, 255, 128]);
  assert.equal(encodePayload(raw).encoding, BYTES_ENCODING);
  assert.deepEqual(decode(raw, BYTES_ENCODING), raw);
  const part = new Uint8Array(new Float32Array([1, 2, 3]).buffer, 4, 4);
  assert.deepEqual([...encodePayload(new DataView(part.buffer, 4, 4)).data], [...part], 'only the part a view shows');
  assert.equal(new TextDecoder().decode(encodeJSON(undefined)), 'null');
});

test('what other clients write is read as what it looks like', () => {
  for (const [text, encoding, want] of [
    ['{"a":1}', 'application/json; charset=utf-8', { a: 1 }], ['{"a":1}', 'application/vnd.x+json', { a: 1 }], ['[1]', 'text/json', [1]],
    ['12', 'text/plain', '12'], ['12', 'zenoh/string', '12'], ['12', 'zenoh/bytes', 12], ['hello', 'zenoh/bytes', 'hello'], ['hello', undefined, 'hello'],
    ['not json', 'application/json', 'not json'],
  ]) assert.deepEqual(decode(bytes(text), encoding), want, `${text} as ${encoding}`);
  const invalid = new Uint8Array([0xff, 0xfe, 0x00]);
  assert.equal(decode(invalid, 'zenoh/bytes'), invalid, 'neither JSON nor text');
  assert.equal(mediaType(' Text/Plain ; charset=x'), 'text/plain');
  assert.equal(mediaType(null), '');
});

test('a sample is parsed once for all who hear it, and never mistaken for another', () => {
  const sample = (text, encoding = 'application/json') => ({ payload: () => ({ toBytes: () => bytes(text) }), encoding: () => encoding, keyexpr: () => 'a/b' });
  const first = decodeSample(sample('{"x":1}'));
  assert.equal(decodeSample(sample('{"x":1}')), first, 'the same value');
  assert.deepEqual(decodeSample(sample('{"x":2}')), { x: 2 });
  assert.equal(decodeSample(sample('{"x":2}', 'text/plain')), '{"x":2}', 'the same bytes as another type');
  assert.equal(decodeSample(sample('')), null);
  const long = JSON.stringify('y'.repeat(9000));
  assert.equal(decodeSample(sample(long)), JSON.parse(long));
});
