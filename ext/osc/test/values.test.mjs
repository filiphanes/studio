/** OSC packets (sdk/node/osc.js) and what they are on the bus (ext/osc/values.js). No sockets. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { decode, decodePacket, encode } from '../../../sdk/node/osc.js';
import { argsOf, commandArg, isPosition, keyOf, valueOf } from '../values.js';

test('osc: the messages the specification prints', () => {
  // "OSC Message Examples": /oscillator/4/frequency with 440.0, and /foo with 1000, -1, "hello", 1.234, 5.678.
  const frequency = '2f6f7363696c6c61746f722f342f6672657175656e6379002c66000043dc0000';
  const foo = '2f666f6f000000002c69697366660000000003e8ffffffff68656c6c6f0000003f9df3b640b5b22d';
  assert.equal(encode('/oscillator/4/frequency', [['f', 440]]).toString('hex'), frequency);
  assert.equal(encode('/foo', [['i', 1000], ['i', -1], ['s', 'hello'], ['f', 1.234], ['f', 5.678]]).toString('hex'), foo);
  assert.deepEqual(decode(Buffer.from(frequency, 'hex')), { address: '/oscillator/4/frequency', args: [440] });
  assert.deepEqual(valueOf(decode(Buffer.from(foo, 'hex')).args), [1000, -1, 'hello', 1.234, 5.678]);
});

test('osc: every type there and back, and arrays', () => {
  const args = [['h', 2 ** 40], ['d', 0.1], ['b', Buffer.from([1, 2, 3, 4, 5])], ['T'], ['F'], ['N'], ['I'], ['s', 'žltý']];
  assert.deepEqual(decode(encode('/all', args)).args, [2 ** 40, 0.1, Buffer.from([1, 2, 3, 4, 5]), true, false, null, true, 'žltý']);
  const nested = Buffer.concat([Buffer.from('/a\0\0,i[ff]\0\0'), Buffer.from('000000013f8000003f000000', 'hex')]);
  assert.deepEqual(decode(nested).args, [1, [1, 0.5]]);
  // 1970 + 1 s; a colour; a character; four MIDI bytes.
  assert.deepEqual(decode(Buffer.concat([Buffer.from('/t\0\0,trcm\0\0\0'), Buffer.from('83aa7e8180000000ff8000ff0000004100903c7f', 'hex')])).args, [1500, 0xff8000ff, 'A', [0, 0x90, 0x3c, 0x7f]]);
  assert.throws(() => encode('/x', [['q', 1]]), /no OSC type/);
});

test('osc: bundles in order, and what is not OSC', () => {
  const element = (packet) => {
    const size = Buffer.alloc(4);
    size.writeInt32BE(packet.length);
    return Buffer.concat([size, packet]);
  };
  const bundle = (...packets) => Buffer.concat([Buffer.from('#bundle\0'), Buffer.from('0000000000000001', 'hex'), ...packets.map(element)]);
  const packet = bundle(encode('/a', [['i', 1]]), bundle(encode('/b'), encode('/c', [['f', 0.5]])), encode('/d'));
  assert.deepEqual(decodePacket(packet).map((m) => [m.address, ...m.args]), [['/a', 1], ['/b'], ['/c', 0.5], ['/d']]);
  assert.deepEqual(decodePacket(bundle()), []);
  for (let cut = 1; cut < packet.length; cut++) assert.doesNotThrow(() => decodePacket(packet.subarray(0, cut)));
  assert.equal(decodePacket(packet.subarray(0, packet.length - 2)), null, 'a bundle cut short is none');
  let deep = encode('/a');
  for (let i = 0; i < 50; i++) deep = bundle(deep);
  assert.equal(decodePacket(deep), null);
  for (const bad of ['', '\0', 'x', '/a\0\0,q\0\0\0\0\0\0', '/a\0\0,i\0\0\0', '/a\0\0,[i\0\0\0\0\x01', '/a\0\0,]\0\0']) assert.equal(decodePacket(Buffer.from(bad, 'latin1')), null, JSON.stringify(bad));
});

test('osc: addresses and values on the bus', () => {
  assert.equal(keyOf('/1/fader1'), '1/fader1');
  for (const bad of ['', '/', 'a', '/a//b', '/a/', '/a b', '/ch/*/mute', '/a?', '/a#b']) assert.equal(keyOf(bad), null, bad);
  assert.equal(valueOf([]), null);
  assert.equal(valueOf([Math.fround(0.825)]), 0.825);
  assert.equal(valueOf([0.1]), 0.1);
  assert.deepEqual(valueOf([1, 'a', Buffer.from([7, 8])]), [1, 'a', [7, 8]]);
  for (const v of [0.5, [0.2, 0.9], [0, 0.4]]) assert.equal(isPosition(v), true, JSON.stringify(v));
  for (const v of [null, 0, 1, 127, 'a', true, [], [60, 127], ['a', 0.5]]) assert.equal(isPosition(v), false, JSON.stringify(v));
});

test('osc: values as arguments', () => {
  assert.deepEqual(argsOf(null), []);
  assert.deepEqual(argsOf([1, 0.5, 'go', true, 2 ** 31]), [['i', 1], ['f', 0.5], ['s', 'go'], ['i', 1], ['f', 2 ** 31]]);
  assert.deepEqual(argsOf([1, false], { numbers: 'float' }), [['f', 1], ['f', 0]]);
  assert.deepEqual(argsOf([1, 'T', 3], { types: 'fTsNi' }), [['f', 1], ['T'], ['s', 'T'], ['N'], ['i', 3]]);
  assert.deepEqual(argsOf('2.5', { types: 'f' }), [['f', 2.5]]);
  for (const [value, types] of [[1, 'ff'], [[1, 2], 'f'], ['x', 'i'], [1, 'q'], [2 ** 31, 'i'], [{ a: 1 }, ''], [[null], '']]) assert.throws(() => argsOf(value, { types }), (err) => err.code === 'invalid', JSON.stringify(value));
});

test('osc: a button runs a command when it is pressed, not when it is let go', () => {
  const optional = { type: ['object', 'null'] };
  for (const input of [undefined, optional]) {
    assert.equal(commandArg(null, input), null);
    assert.equal(commandArg(1, input), null);
    assert.equal(commandArg(127, input), null);
    assert.equal(commandArg(true, input), null);
    assert.equal(commandArg(0, input), undefined);
    assert.equal(commandArg(false, input), undefined);
  }
  assert.equal(commandArg(0, { type: ['boolean', 'null'] }), 0, 'a command that takes on and off gets both');
  assert.equal(commandArg(0, { type: 'integer' }), 0);
  assert.equal(commandArg(0, { $ref: '#/$defs/x' }), 0);
  assert.equal(commandArg('stage', optional), 'stage');
});
