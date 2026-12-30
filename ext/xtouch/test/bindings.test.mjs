/** The pure half of the X-Touch extension: ranges, dial steps, rings, strips, LEDs and button values. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ButtonState } from '../xtouch.js';
import { ascii, buttonLed, colourOf, faderFromValue, formatValue, nextButtonValue, ringMask, rounded, stripsOf, valueFromDial, valueFromFader } from '../bindings.js';
import { FADER_MAX, buttonOf, controlOf, dialOf, faderOf, touchOf } from '../controls.js';

test('controls: notes, dials, faders and touches map to their names', () => {
  assert.equal(faderOf(0).id, 'fader/1');
  assert.equal(faderOf(8).id, 'fader/main');
  assert.equal(dialOf(16).id, 'dial/1');
  assert.equal(dialOf(60).id, 'dial/jog');
  assert.equal(buttonOf(0).id, 'button/rec/1');
  assert.equal(buttonOf(16).id, 'button/mute/1');
  assert.equal(buttonOf(24).id, 'button/select/1');
  assert.equal(buttonOf(32).id, 'button/encoder/1');
  assert.equal(buttonOf(40).id, 'button/track');
  assert.equal(buttonOf(54).id, 'button/f1');
  assert.equal(buttonOf(90).id, 'button/solo');
  assert.equal(buttonOf(94).id, 'button/play');
  assert.equal(buttonOf(101).id, 'button/scrub');
  assert.equal(buttonOf(102), null);
  assert.equal(touchOf(104), 'touch/1');
  assert.equal(touchOf(112), 'touch/main');
  assert.equal(touchOf(103), null);
  assert.equal(controlOf('fader/3').channel, 3);
  assert.equal(controlOf('button/play').channel, null);
  assert.equal(controlOf('nope'), null);
});

test('bindings: faders map both ways over min..max with the set digits', () => {
  assert.equal(valueFromFader(0, {}), 0);
  assert.equal(valueFromFader(FADER_MAX, {}), 1);
  assert.equal(valueFromFader(FADER_MAX / 2, {}), 0.5);
  assert.equal(valueFromFader(FADER_MAX, { min: 0, max: 10, digits: 0 }), 10);
  assert.equal(valueFromFader(8000, { min: 0, max: 1, digits: 3 }), 0.488);
  assert.equal(faderFromValue(0, { min: 0, max: 10 }), 0);
  assert.equal(faderFromValue(5, { min: 0, max: 10 }), 8192);
  assert.equal(faderFromValue(10, { min: 0, max: 10 }), FADER_MAX);
  assert.equal(faderFromValue(99, { min: 0, max: 10 }), FADER_MAX);
  assert.equal(faderFromValue('x', { min: 0, max: 10 }), null);
});

test('bindings: dials step from the current value, or from zero when in range', () => {
  assert.equal(valueFromDial(undefined, 1, {}), 0.01);
  assert.equal(valueFromDial(undefined, 1, { min: 0, max: 100, digits: 0, step: 1 }), 1);
  assert.equal(valueFromDial(0.5, -1, {}), 0.49);
  assert.equal(valueFromDial(0.5, 100, {}), 1);
  assert.equal(valueFromDial(undefined, -1, { min: 1, max: 5, digits: 0, step: 1 }), 1);
  assert.equal(rounded(-0.0001, 2), 0, 'no negative zero');
});

test('bindings: LED rings show a bar, a pan mark or the automatic choice', () => {
  assert.equal(ringMask(0.5, {}), 127); // 7 of 13 LEDs
  assert.equal(ringMask(1, {}), 8191);
  assert.equal(ringMask(0, {}), 0);
  assert.equal(ringMask(0, { min: -1, max: 1 }), 1 << 6); // centre mark
  assert.equal(ringMask(-1, { min: -1, max: 1 }), 1);
  assert.equal(ringMask(1, { min: -1, max: 1 }), 1 << 12);
  assert.equal(ringMask(0, { min: -1, max: 1, ring: 'bar' }), 127);
  assert.equal(ringMask(0.5, { ring: 'pan' }), 1 << 6);
  assert.equal(ringMask('x', {}), null);
});

test('bindings: strip text, colours and values are what the seven-character lines can hold', () => {
  assert.equal(ascii('Pán Bôh'), 'Pan Boh');
  assert.equal(ascii('123456789'), '1234567');
  assert.equal(formatValue(0.5, {}), '0.5');
  assert.equal(formatValue(12.345, { digits: 2 }), '12.35');
  assert.equal(formatValue(12, { digits: 0 }), '12');
  assert.equal(formatValue(5, { digits: 0, unit: ' dB' }), '5 dB');
  assert.equal(formatValue(true, {}), 'ON');
  assert.equal(formatValue(false, {}), 'OFF');
  assert.equal(formatValue(undefined, {}), '');
  assert.equal(colourOf({}), 7);
  assert.equal(colourOf({ color: 'red' }), 1);
  assert.equal(colourOf({ color: 'magenta' }), 5);
  assert.equal(colourOf({ color: 3 }), 3);
});

test('bindings: a channel strip belongs to the fader, then the dial, then a button', () => {
  const binding = (control, record, value) => ({ id: `b-${control}`, record: { control, ...record }, value });
  const withAll = [
    binding('dial/1', { key: 'k', label: 'Dial' }, 1),
    binding('fader/1', { key: 'k', label: 'Fader', color: 'green', show: true }, 0.5),
    binding('button/mute/1', { key: 'k', label: 'Mute' }, true),
  ];
  let strips = stripsOf(withAll);
  assert.deepEqual(strips[0], { top: 'Fader', bottom: '0.5', colour: 2, inverted: false });
  assert.deepEqual(strips[1], { top: '', bottom: '', colour: 0, inverted: false });

  strips = stripsOf(withAll.filter((b) => b.record.control !== 'fader/1'));
  assert.equal(strips[0].top, 'Dial');
  strips = stripsOf([withAll[2]]);
  assert.equal(strips[0].top, 'Mute');
  assert.equal(strips[0].bottom, 'ON');

  strips = stripsOf([
    binding('button/solo/1', { key: 'k', label: 'Solo' }, false),
    binding('button/select/1', { key: 'k', label: 'Sel' }, false),
  ]);
  assert.equal(strips[0].top, 'Sel', 'select outranks solo');

  strips = stripsOf([binding('fader/1', { key: 'k', show: false }, 0.5)]);
  assert.deepEqual(strips[0], { top: '', bottom: '', colour: 0, inverted: false }, 'no label and not shown: nobody owns it');

  strips = stripsOf([binding('fader/main', { key: 'k', label: 'Main' }, 0.5)]);
  assert.deepEqual(strips[0], { top: '', bottom: '', colour: 0, inverted: false }, 'main has no strip');
});

test('bindings: button LEDs and values follow a key or are on while held', () => {
  const keyed = { key: 'x' };
  assert.equal(buttonLed(keyed, true, false), ButtonState.ON);
  assert.equal(buttonLed(keyed, false, true), ButtonState.OFF, 'a keyed button follows the key, not the finger');
  assert.equal(buttonLed(keyed, 0, false), ButtonState.OFF);
  assert.equal(buttonLed(keyed, 'text', false), ButtonState.ON);
  const commandOnly = { command: 'lyrics.next' };
  assert.equal(buttonLed(commandOnly, undefined, false), ButtonState.OFF);
  assert.equal(buttonLed(commandOnly, undefined, true), ButtonState.ON);

  assert.equal(nextButtonValue(undefined, {}), true);
  assert.equal(nextButtonValue(true, {}), false);
  assert.equal(nextButtonValue(false, {}), true);
  assert.equal(nextButtonValue(0, {}), 1);
  assert.equal(nextButtonValue(5, {}), 0);
  assert.equal(nextButtonValue(false, { value: 'x' }), 'x');
});
