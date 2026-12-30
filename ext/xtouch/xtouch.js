/**
 * Behringer X-Touch in Xctl mode: the packet codec and the board's state, with no sockets inside.
 *
 *   const xtouch = new XTouch((packet) => socket.send(packet, 10111, address));
 *   xtouch.registerFaderCallback((channel, level) => …);        // channel 0..8, 8 is main; level 0..16383
 *   xtouch.registerFaderStateCallback((fader, isTouched) => …); // 0..8
 *   xtouch.registerDialCallback((controller, delta) => …);      // controller 16..23, 60 is the jog wheel; delta ±1..
 *   xtouch.registerButtonCallback((note, isPressed) => …);      // note 0..101
 *   xtouch.handlePacket(bytes);                                 // incoming UDP datagram
 *   xtouch.setFaderLevel(0, 12800); xtouch.setScribble(0, { topText: 'Ch 1', botText: 'Kick', colour: Colours.RED });
 *   xtouch.checkIdle();                                          // call about once a second: keepalive and refresh
 *
 * Xctl is the community-documented MIDI-like protocol the X-Touch speaks over UDP port 10111: SysEx carries the
 * scribble strips, displays and keepalive; notes carry button LEDs and transport presses; 14-bit pitch bend moves
 * motors and reports faders; CC moves the encoders and sets their LED rings.
 */

export const XTOUCH_PORT = 10111;
export const FADER_MAX = 16383;

/** Colours of a scribble strip, as the Xctl colour byte's low three bits. */
export const Colours = Object.freeze({
  OFF: 0,
  BLACK: 0,
  RED: 1,
  GREEN: 2,
  YELLOW: 3,
  BLUE: 4,
  PINK: 5,
  MAGENTA: 5,
  CYAN: 6,
  WHITE: 7,
});

/** LED states of a button. Xctl calls flashing 1 and solid anything from 2 to 127; the board's own is 2. */
export const ButtonState = Object.freeze({
  OFF: 0,
  FLASHING: 1,
  BLINK: 1,
  ON: 2,
});

const PROBE = Buffer.from([0xf0, 0x00, 0x20, 0x32, 0x58, 0x54, 0x00, 0xf7]);
const PROBE_REPLY = Buffer.from([0xf0, 0x00, 0x20, 0x32, 0x58, 0x54, 0x01, 0xf7]);
const IDLE = Buffer.from([0xf0, 0x00, 0x00, 0x66, 0x14, 0x00, 0xf7]);
const COLOUR_BY_NAME = Object.fromEntries(
  Object.entries({ off: 0, black: 0, red: 1, green: 2, yellow: 3, blue: 4, pink: 5, magenta: 5, cyan: 6, white: 7 }),
);
const DIGIT_BITS = { 0: 0x3f, 1: 0x06, 2: 0x5b, 3: 0x4f, 4: 0x66, 5: 0x6d, 6: 0x7d, 7: 0x07, 8: 0x7f, 9: 0x6f, '-': 0x40, ' ': 0 };
for (const [letter, bits] of Object.entries({ a: 0x77, b: 0x7c, c: 0x58, d: 0x5e, e: 0x79, f: 0x71 })) {
  DIGIT_BITS[letter] = bits;
  DIGIT_BITS[letter.toUpperCase()] = bits;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const integer = (v, lo, hi) => {
  const n = Number(v);
  return Number.isFinite(n) ? clamp(Math.trunc(n), lo, hi) : lo;
};

/** The seven bytes of one scribble line: ASCII, padded with NUL. */
function scribbleLine(text) {
  const out = Buffer.alloc(7);
  const plain = String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  for (let i = 0; i < 7; i++) {
    const code = plain.charCodeAt(i);
    out[i] = code >= 0x20 && code <= 0x7e ? code : 0;
  }
  return out;
}

function colourValue(colour) {
  if (typeof colour === 'number') return integer(colour, 0, 7);
  return COLOUR_BY_NAME[String(colour ?? 'white').toLowerCase()] ?? Colours.WHITE;
}

export class XTouch {
  /** @param {(packet: Buffer) => void} send */
  constructor(send) {
    this._send = typeof send === 'function' ? send : () => {};
    this._faderCallback = null;
    this._faderStateCallback = null;
    this._dialCallback = null;
    this._buttonCallback = null;

    this._buttons = new Uint8Array(116);
    this._dials = new Uint16Array(8);
    this._meters = new Uint8Array(8);
    this._faders = new Uint16Array(9);
    this._segments = new Uint8Array(12);
    this._scribbles = Array.from({ length: 8 }, () => ({ topText: '', botText: '', colour: Colours.WHITE, inverted: false }));
    this._lastIdle = 0;
    this._refreshNeeded = false;
  }

  registerFaderCallback(handler) {
    this._faderCallback = handler;
    return this;
  }

  registerFaderStateCallback(handler) {
    this._faderStateCallback = handler;
    return this;
  }

  registerDialCallback(handler) {
    this._dialCallback = handler;
    return this;
  }

  registerButtonCallback(handler) {
    this._buttonCallback = handler;
    return this;
  }

  _sendPacket(packet) {
    this._send(packet);
  }

  // ── outgoing: faders, rings, buttons, scribbles, displays ──

  /** Move a motorised fader (0 to 8, 8 is main) to a 14-bit position (0 to 16383; about 12800 is 0 dB). */
  setFaderLevel(channel, level) {
    if (!Number.isInteger(channel) || channel < 0 || channel > 8) return this;
    this._faders[channel] = integer(level, 0, FADER_MAX);
    this._sendSingleFader(channel);
    return this;
  }

  _sendSingleFader(channel) {
    const level = this._faders[channel];
    this._sendPacket(Buffer.from([0xe0 + channel, level & 0x7f, (level >> 7) & 0x7f]));
  }

  sendAllFaders() {
    const packet = Buffer.alloc(27);
    for (let i = 0; i < 9; i++) {
      packet[i * 3] = 0xe0 + i;
      packet[i * 3 + 1] = this._faders[i] & 0x7f;
      packet[i * 3 + 2] = (this._faders[i] >> 7) & 0x7f;
    }
    this._sendPacket(packet);
  }

  /** A meter segment of channel 0..7: 0 (dark) to 8 (all lit); meters need sendAllMeters() repeatedly. */
  setMeterLevel(channel, level) {
    if (!Number.isInteger(channel) || channel < 0 || channel > 7) return this;
    this._meters[channel] = integer(level, 0, 8);
    return this;
  }

  sendAllMeters() {
    const packet = Buffer.alloc(9);
    packet[0] = 0xd0;
    for (let i = 0; i < 8; i++) packet[i + 1] = (i << 4) + this._meters[i];
    this._sendPacket(packet);
  }

  /** One mark around a dial's ring: position −6 (left) to +6 (right). */
  setDialPan(channel, position) {
    if (!Number.isInteger(channel) || channel < 0 || channel > 7) return this;
    const at = clamp(Math.round(Number(position) || 0), -6, 6);
    this._dials[channel] = 1 << (at + 6);
    this._sendSingleDial(channel);
    return this;
  }

  /** A bar from the left of a dial's ring: level 0 to 13 LEDs. */
  setDialLevel(channel, level) {
    if (!Number.isInteger(channel) || channel < 0 || channel > 7) return this;
    const n = integer(level, 0, 13);
    this._dials[channel] = n === 0 ? 0 : ((1 << n) - 1) & 0x3fff;
    this._sendSingleDial(channel);
    return this;
  }

  /** The 13 ring LEDs as a bit mask (bit 0 is the leftmost). */
  setDialLeds(channel, mask) {
    if (!Number.isInteger(channel) || channel < 0 || channel > 7) return this;
    this._dials[channel] = integer(mask, 0, 0x3fff);
    this._sendSingleDial(channel);
    return this;
  }

  _sendSingleDial(channel) {
    const bits = this._dials[channel];
    this._sendPacket(Buffer.from([0xb0, 0x30 + channel, bits & 0x7f, 0x38 + channel, (bits >> 7) & 0x7f]));
  }

  sendAllDials() {
    const packet = Buffer.alloc(1 + 8 * 4);
    packet[0] = 0xb0;
    for (let i = 0; i < 8; i++) {
      const bits = this._dials[i];
      packet[1 + i * 4] = 0x30 + i;
      packet[2 + i * 4] = bits & 0x7f;
      packet[3 + i * 4] = 0x38 + i;
      packet[4 + i * 4] = (bits >> 7) & 0x7f;
    }
    this._sendPacket(packet);
  }

  /** One button LED (0 to 115), or a state from ButtonState. */
  setSingleButton(note, state) {
    const n = integer(note, 0, 115);
    const value = typeof state === 'string' ? (ButtonState[state.toUpperCase()] ?? ButtonState.OFF) : integer(state, 0, 127);
    this._buttons[n] = value;
    this._sendPacket(Buffer.from([0x90, n, value]));
    return this;
  }

  sendAllButtons() {
    const packet = Buffer.alloc(1 + 116 * 2);
    packet[0] = 0x90;
    for (let i = 0; i < 116; i++) {
      packet[1 + i * 2] = i;
      packet[2 + i * 2] = this._buttons[i];
    }
    this._sendPacket(packet);
  }

  /** One scribble strip (0 to 7): `{ topText, botText, colour, inverted }`. */
  setScribble(channel, info = {}) {
    if (!Number.isInteger(channel) || channel < 0 || channel > 7) return this;
    const pad = {
      topText: String(info.topText ?? ''),
      botText: String(info.botText ?? info.bottomText ?? ''),
      colour: colourValue(info.colour ?? info.color),
      inverted: info.inverted === true || info.inverted === 1,
    };
    this._scribbles[channel] = pad;
    this._sendScribble(channel);
    return this;
  }

  _sendScribble(channel) {
    const pad = this._scribbles[channel];
    const packet = Buffer.alloc(22);
    packet[0] = 0xf0;
    packet[1] = 0x00;
    packet[2] = 0x00;
    packet[3] = 0x66;
    packet[4] = 0x58;
    packet[5] = 0x20 + channel;
    packet[6] = pad.colour + (pad.inverted ? 0x40 : 0);
    scribbleLine(pad.topText).copy(packet, 7);
    scribbleLine(pad.botText).copy(packet, 14);
    packet[21] = 0xf7;
    this._sendPacket(packet);
  }

  sendAllScribble() {
    for (let i = 0; i < 8; i++) this._sendScribble(i);
  }

  _setSegment(index, value) {
    if (index >= 0 && index < 12) this._segments[index] = value & 0x7f;
  }

  sendSegments() {
    const packet = Buffer.alloc(25);
    packet[0] = 0xb0;
    for (let i = 0; i < 12; i++) {
      packet[1 + i * 2] = 0x60 + i;
      packet[2 + i * 2] = this._segments[i];
    }
    this._sendPacket(packet);
  }

  _displayNumber(start, length, value, zeros = false) {
    const n = Math.trunc(Number(value) || 0);
    const digits = String(Math.abs(n));
    let text = zeros ? digits.padStart(length, '0') : digits.padStart(length, ' ');
    if (n < 0) text = `-${digits.padStart(length - 1, zeros ? '0' : ' ')}`;
    const body = text.slice(-length);
    for (let i = 0; i < length; i++) this._setSegment(start + i, DIGIT_BITS[body[i]] ?? 0);
  }

  /** The two assignment digits: −9 to 99. */
  setAssignment(value) {
    const v = Math.trunc(Number(value) || 0);
    if (v < -9 || v > 99) return this;
    this._displayNumber(0, 2, v);
    this.sendSegments();
    return this;
  }

  /** Hours, minutes, seconds and frames on the timecode display. */
  setHMSF(h, m, s, f) {
    this._displayNumber(2, 3, h);
    this._displayNumber(5, 2, m);
    this._displayNumber(7, 2, s);
    this._displayNumber(9, 3, f);
    this.sendSegments();
    return this;
  }

  /** The frames readout: −99 to 999. */
  setFrames(value) {
    const v = Math.trunc(Number(value) || 0);
    if (v < -99 || v > 999) return this;
    this._displayNumber(9, 3, v);
    this.sendSegments();
    return this;
  }

  /** Hours, minutes and seconds of a Date on the timecode display (the frames stay as they were). */
  setTime(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) return this;
    this._displayNumber(2, 3, d.getHours());
    this._displayNumber(5, 2, d.getMinutes(), true);
    this._displayNumber(7, 2, d.getSeconds(), true);
    this.sendSegments();
    return this;
  }

  /** Every LED, ring, fader, scribble strip and segment, as the board's cached state holds them. */
  sendAllBoard() {
    this.sendAllButtons();
    this.sendAllDials();
    this.sendAllFaders();
    this.sendAllScribble();
    this.sendSegments();
  }

  // ── incoming ──

  /**
   * Handle one UDP datagram from the board. Returns whether it was recognised (a probe is answered through the
   * send callback; a probe from the board says its server is there and gets the Xctl reply).
   */
  handlePacket(bytes) {
    const packet = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (!packet.length) return false;
    this.checkIdle();
    if (packet.equals(PROBE)) {
      this._sendPacket(PROBE_REPLY);
      return true;
    }
    if (packet.length >= 6 && packet[0] === 0xf0 && packet[1] === 0x00 && packet[2] === 0x00 && packet[3] === 0x66 && packet[4] === 0x58 && packet[5] === 0x01) {
      return true; // the board's own version heartbeat
    }
    if (packet.length !== 3) return false;
    const [status, d1, d2] = packet;
    if (status === 0x90 && d1 >= 0x68 && d1 <= 0x70) {
      this._faderStateCallback?.(d1 - 0x68, d2 !== 0);
      return true;
    }
    if (status === 0x90) {
      this._buttonCallback?.(d1, d2 !== 0);
      return true;
    }
    if (status === 0xb0) {
      const delta = d2 & 0x40 ? -(d2 & 0x0f) : d2 & 0x0f;
      this._dialCallback?.(d1, delta);
      return true;
    }
    if ((status & 0xf0) === 0xe0 && (status & 0x0f) <= 8) {
      this._faderCallback?.(status & 0x0f, d1 + (d2 << 7));
      return true;
    }
    return false;
  }

  /** Keep the link alive (the board shows "MIDI: No Link" without it) and refresh the board after a gap. */
  checkIdle() {
    const now = Math.floor(Date.now() / 1000);
    if (now === this._lastIdle) return;
    this._sendPacket(IDLE);
    if (this._refreshNeeded) {
      this.sendAllBoard();
      this._refreshNeeded = false;
    }
    if (now - this._lastIdle > 5) this._refreshNeeded = true;
    this._lastIdle = now;
  }
}

export const packets = { PROBE, PROBE_REPLY, IDLE };
