/** The Xctl codec of xtouch.js: packet bytes out, callbacks and probe answers in. No sockets. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ButtonState, Colours, XTOUCH_PORT, XTouch, packets } from '../xtouch.js';

function board() {
  const sent = [];
  const events = { fader: [], touch: [], dial: [], button: [] };
  const xtouch = new XTouch((packet) => sent.push(Buffer.from(packet)));
  xtouch.registerFaderCallback((channel, level) => events.fader.push([channel, level]));
  xtouch.registerFaderStateCallback((fader, touched) => events.touch.push([fader, touched]));
  xtouch.registerDialCallback((cc, delta) => events.dial.push([cc, delta]));
  xtouch.registerButtonCallback((note, pressed) => events.button.push([note, pressed]));
  // First incoming packet sends the keepalive; settle that so every test starts with a clean send log.
  xtouch.checkIdle();
  sent.length = 0;
  return { xtouch, sent, events, hex: (packet) => packet.toString('hex') };
}

test('xtouch: port, colours and button states', () => {
  assert.equal(XTOUCH_PORT, 10111);
  assert.equal(Colours.RED, 1);
  assert.equal(Colours.WHITE, 7);
  assert.equal(ButtonState.OFF, 0);
  assert.equal(ButtonState.FLASHING, 1);
  assert.equal(ButtonState.ON, 2);
});

test('xtouch: faders, buttons, rings, meters, scribbles and displays go out as Xctl packets', () => {
  const { xtouch, sent, hex } = board();

  xtouch.setFaderLevel(0, 12800);
  assert.equal(hex(sent.at(-1)), 'e00064'); // 12800 = 100 << 7, 0 dB mark
  xtouch.setFaderLevel(8, 16383);
  assert.equal(hex(sent.at(-1)), 'e87f7f');
  xtouch.setFaderLevel(0, 99999); // clamped to 16383
  assert.equal(hex(sent.at(-1)), 'e07f7f');

  xtouch.setSingleButton(54, ButtonState.ON);
  assert.equal(hex(sent.at(-1)), '903602');
  xtouch.setSingleButton(0, ButtonState.FLASHING);
  assert.equal(hex(sent.at(-1)), '900001');
  xtouch.setSingleButton(0, 'off');
  assert.equal(hex(sent.at(-1)), '900000');

  xtouch.setDialPan(0, 0); // centre mark = bit 6
  assert.equal(hex(sent.at(-1)), 'b030403800');
  xtouch.setDialLevel(1, 13); // 13 LEDs = 0x1fff
  assert.equal(hex(sent.at(-1)), 'b0317f393f');
  xtouch.setDialLeds(2, 0b1000000000001);
  assert.equal(hex(sent.at(-1)), 'b032013a20');

  xtouch.setScribble(0, { topText: 'Ch 1', botText: 'Kick', colour: Colours.RED, inverted: false });
  assert.equal(sent.at(-1).length, 22);
  assert.equal(hex(sent.at(-1)), 'f0000066582001' + '43682031000000' + '4b69636b000000' + 'f7');
  xtouch.setScribble(1, { topText: 'Pán', bottomText: '12345678', colour: 'magenta', inverted: true });
  assert.equal(hex(sent.at(-1)), 'f0000066582145' + '50616e00000000' + '31323334353637' + 'f7', 'accent stripped, truncated to 7, inverted flag');
  xtouch.setScribble(7, { topText: 'Master', botText: '0 dB', colour: Colours.CYAN });
  assert.equal(sent.at(-1)[6], 0x06);

  xtouch.setAssignment(12);
  let p = sent.at(-1);
  assert.equal(p.length, 25);
  assert.equal(p[0], 0xb0);
  assert.equal(hex(p.subarray(0, 5)), 'b06006615b');
  xtouch.setAssignment(1);
  p = sent.at(-1);
  assert.equal(p[2], 0x00);
  assert.equal(p[4], 0x06); // " 1"
  xtouch.setFrames(999);
  p = sent.at(-1);
  assert.equal(p[20], 0x6f); // segment 9, '9'
  assert.equal(p[24], 0x6f); // segment 11, '9'

  const date = new Date(2026, 11, 30, 9, 5, 7);
  xtouch.setTime(date);
  p = sent.at(-1);
  assert.equal(p[6], 0x00); // hours "  9": first digit space
  assert.equal(p[8], 0x00);
  assert.equal(p[10], 0x6f); // '9'
  assert.equal(p[12], 0x3f); // minutes 05: '0'
  assert.equal(p[14], 0x6d); // '5'
  assert.equal(p[16], 0x3f); // seconds 07: '0'
  assert.equal(p[18], 0x07); // '7'

  xtouch.setMeterLevel(0, 8);
  xtouch.setMeterLevel(1, 5);
  xtouch.sendAllMeters();
  assert.equal(hex(sent.at(-1)), 'd00815203040506070');
});

test('xtouch: full-board packets for a reset board', () => {
  const { xtouch, sent } = board();
  xtouch.setSingleButton(0, ButtonState.ON);
  sent.length = 0;
  xtouch.sendAllBoard();
  assert.equal(sent[0].length, 233); // all buttons
  assert.deepEqual([...sent[0].subarray(0, 3)], [0x90, 0, 0x02]);
  assert.equal(sent[1].length, 33); // all dial rings
  assert.equal(sent[2].length, 27); // all faders
  assert.equal(sent.length, 3 + 8 + 1); // + 8 scribble strips + segments
  assert.equal(sent.at(-1).length, 25);
});

test('xtouch: incoming faders, touches, dials and buttons reach their callbacks', () => {
  const { xtouch, events } = board();
  assert.equal(xtouch.handlePacket(Buffer.from([0xe3, 0x00, 0x40])), true);
  assert.deepEqual(events.fader, [[3, 0x40 << 7]]);
  assert.equal(xtouch.handlePacket(Buffer.from([0xe8, 0x7f, 0x7f])), true);
  assert.deepEqual(events.fader.at(-1), [8, 16383]);

  assert.equal(xtouch.handlePacket(Buffer.from([0x90, 0x68, 0x7f])), true); // note 104 = fader 0 touch
  assert.equal(xtouch.handlePacket(Buffer.from([0x90, 0x68, 0x00])), true);
  assert.equal(xtouch.handlePacket(Buffer.from([0x90, 0x70, 0x7f])), true); // note 112 = main touch
  assert.deepEqual(events.touch, [[0, true], [0, false], [8, true]]);
  assert.equal(events.button.length, 0, 'touches are not button presses');

  assert.equal(xtouch.handlePacket(Buffer.from([0x90, 54, 0x7f])), true);
  assert.equal(xtouch.handlePacket(Buffer.from([0x90, 54, 0x00])), true);
  assert.equal(xtouch.handlePacket(Buffer.from([0x90, 32, 0x7f])), true); // encoder push
  assert.deepEqual(events.button, [[54, true], [54, false], [32, true]]);

  assert.equal(xtouch.handlePacket(Buffer.from([0xb0, 0x10, 0x01])), true);
  assert.equal(xtouch.handlePacket(Buffer.from([0xb0, 0x10, 0x41])), true);
  assert.equal(xtouch.handlePacket(Buffer.from([0xb0, 0x3c, 0x41])), true); // jog wheel
  assert.deepEqual(events.dial, [[16, 1], [16, -1], [60, -1]]);
});

test('xtouch: probes are answered and odd packets are ignored', () => {
  const { xtouch, sent } = board();
  sent.length = 0;
  assert.equal(xtouch.handlePacket(packets.PROBE), true);
  assert.deepEqual(sent.at(-1), packets.PROBE_REPLY);
  assert.equal(xtouch.handlePacket(Buffer.from([0xf0, 0x00, 0x00, 0x66, 0x58, 0x01, 0x30, 0xf7])), true);
  assert.equal(xtouch.handlePacket(Buffer.from([0x12, 0x34])), false);
  assert.equal(xtouch.handlePacket(Buffer.alloc(0)), false);
  xtouch.checkIdle();
  sent.length = 0;
  xtouch.checkIdle();
  assert.equal(sent.length, 0, 'no second keepalive in the same second');
});
