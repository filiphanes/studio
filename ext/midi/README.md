# MIDI

Lets a MIDI keyboard, a pad, a control surface or another program drive the studio, and the studio light its buttons and
move its faders. This extension carries messages and maps nothing: each one is published on the bus, and a
[Logic](../logic/README.md) rule turns it into a value or a command, or a value into a message.

It is off until somebody enables it in the **Extensions** panel.

## Using it

1. Plug the device into any machine of the show that runs the extension. It appears in the **MIDI** panel under
   *Available*; press **Use**.
2. Press the key or move the control: it appears under *Received*.
3. In **Logic**, make a rule, add a source, press **Learn** and then the key or the control. (⧉ under *Received* copies
   the key for typing it in.) Then:
   - a button: **Act once**, on the condition that its value is above 0, with a command as the target, such as
     `lyrics/@command/next`. The condition is there because a key sends one message when it is pressed and another when
     it is let go. A program change needs none;
   - a fader: **Follow**, with a range that turns 0 to 127 into the target's own.

To send:

- **A light or a motor fader** is a Logic rule: **Follow** the value, with `midi/@out/<device>/note/1/36` or
  `midi/@out/<device>/cc/1/7` as the target. True and false are 127 and 0; for a fader give the range, such as 0 to 1
  into 0 to 127, with no decimals.
- **A cue** sends a message with **+ › MIDI message** in the Rundown (the command `midi.send`), such as `program/1/5`. It
  fails, and says why, when the device is not connected.

A device is known by its id, not by its port: plugged into another machine, choose that **Machine** in its card, and
every rule goes on working.

## What arrives

`midi/@in/<device>/…`, with channels from 1 to 16 and every other number as the message has it, from 0:

| Key | Value |
| --- | --- |
| `note/<channel>/<note>` | how hard it was pressed, 1 to 127; 0 when it is let go |
| `cc/<channel>/<controller>` | 0 to 127 |
| `bend/<channel>` | 0 to 16383, 8192 in the middle (also the faders of Mackie-type surfaces) |
| `pressure/<channel>`, `pressure/<channel>/<note>` | 0 to 127 |
| `program/<channel>` | the program, 0 to 127: for a rule that follows it |
| `program/<channel>/<program>` | nothing: for a rule about one program, which runs each time it is sent |
| `song`, `start`, `continue`, `stop` | the song's number; nothing for the others |

- **Programs from 1:** many devices show program 0 as 1. *Received* shows what is really sent.
- **Notes have numbers, not names:** makers do not agree whether 60 is C3 or C4.
- **Faders** are passed on at most every 20 ms, and where one stopped always arrives. 0 and 127 are never held back,
  since they are also how a button says that it was let go and pressed.
- **Endless encoders** have to be set to send positions ("absolute"). One that sends steps loses some of them here.
- **Not passed on:** MIDI clock, system exclusive (with MIDI Machine Control and MIDI Show Control), song position.
  Timecode has its own way, below. 14-bit controllers and NRPN arrive as the plain controllers they are made of.
- **A key that nobody can let go any more** is let go for them: when the cable is pulled, the device is removed or
  given another input, or its sender says "all notes off".

## What is sent

`midi/@out/<device>/…` and the command take the same keys and numbers. A number past the end is the end; anything that is
no message is refused, with an error event for a rule and an answer for a cue.

- **Faders** are sent at most every 20 ms, and where one should stop always arrives.
- **A fader in somebody's hand** is not pulled: what a rule sends to a control waits until 250 ms after it last moved. A
  cue does not wait.
- **A device that comes back** has forgotten its lights and faders. It is told again the last note, controller and bend
  of each kind it was sent, also what changed while it was away. Programs, start and stop are not repeated.
- **Colours of pads** are usually the velocity of the note or its channel: see the maker's table. Surfaces that want
  system exclusive first, or for their displays, are not served.

## Timecode

Tick **Timecode** at the device that sends MIDI Time Code (a playback computer, a recorder, an interface that reads LTC),
and it is the clock of the [lighting](../dmx/README.md): cuelists with timecode follow it. The first message switches a
clock that is off to timecode, so it has to be ticked; the lighting has one clock, and ticking another device moves it.

- 24, 25 and 30 frames are recognised. 30 drop-frame is counted as plain 30.
- The position is that of the start of each message, which takes two frames to arrive: the lighting is that much behind.
- Only running timecode counts. Where a player that stands still was moved to is not passed on (a "full frame" message).

## Devices

- **One instance per machine** (`"instances": "agent"`): a port belongs to a machine. The device's document names both,
  and only that machine opens the port and sends.
- **Unplugged and back:** the card says *Not connected*, and the device plays again as soon as the system has it
  back. The Rundown's show check (✓) reports a device that is not there.
- **Two devices of one make** have the same port name; the second is "<name> (2)", in the system's order, which may be
  another after they are plugged in again.
- **Windows** gives a port to one program at a time. If another has it, the card says so, and it is tried again every
  5 s. macOS and Linux share ports.
- **Linux** needs ALSA's library (`libasound2`).

## Code

- `backend.js`: the devices, their ports, and noticing that one went.
- `messages.js`: what each message is on the bus, and back.
- `native.js`: loads RtMidi and names the ports. What is copied, and from where: [THIRD_PARTY.md](THIRD_PARTY.md).
- `sdk/node/pace.js`: how often a fader is passed on, shared with [osc](../osc/README.md).
- `test/messages.test.mjs` needs nothing; the others use virtual ports (macOS, Linux with ALSA) and a scratch hub:
  `test/midi.test.mjs` what arrives, `test/midi-out.test.mjs` what is sent and the timecode (with `dmx-host`),
  `test/midi-panel.test.mjs` the panel in a browser.
