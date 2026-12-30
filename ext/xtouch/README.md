# X-Touch

A Behringer X-Touch in **Xctl** mode over Ethernet, as a control surface for the studio: each fader, encoder and
button is bound to a value, a command, or both, and the surface shows the state back — motor faders, scribble strips,
button LEDs, encoder rings and the clock. It carries Xctl through `xtouch.js` and is off until an operator enables it
in the **Extensions** panel.

## Setting up the controller

1. On the X-Touch, hold **Select 1** while switching it on. Set **Mode** to `Xctl`, **Ifc** to `Network`, and **Slv
   IP** to the address of the machine leading the show (the hub that runs this extension). Leave DHCP on or set a
   static address, press **Select 1** to exit, then power-cycle.
2. The controller sends an Xctl probe to UDP port **10111** every few seconds. The extension listens there, learns
   the controller's address from its first packet, and answers; no address has to be entered. The **Bindings** panel
   says when it is connected and at which address.
3. If another program uses port 10111, the panel says so and the extension tries again every 5 seconds. To use
   another port, or choose the machine/interface, set `port`, `host` or `devicePort` in the launch configuration:

   ```json
   "config/agent/booth": { "launch": ["xtouch"], "config": { "xtouch": { "port": 10111, "host": "192.168.1.10" } } }
   ```

   `devicePort` is where packets are sent back to the controller; it defaults to `port`. `timeoutMs` (default 8000)
   is how long silence means the controller is away. One controller is served per show (the extension's leader).

## Bindings

A binding is a record `xtouch/bind/<id>`, edited in the **Bindings** panel or in the Inspector, and undone with the
usual undo. Nothing is written to the controller until a binding exists and the controller has been seen.

| Field | What it does |
| --- | --- |
| `control` | `fader/1`…`fader/8`, `fader/main`, `dial/1`…`dial/8`, `dial/jog`, or a button: `button/rec/1`, `button/solo/1`, `button/mute/1`, `button/select/1`, `button/encoder/1`, `button/f1`…`button/f8`, `button/track`, `button/send`, `button/pan`, `button/plugin`, `button/eq`, `button/inst`, `button/bank-left`, `button/bank-right`, `button/channel-left`, `button/channel-right`, `button/flip`, `button/global-view`, `button/name-value`, `button/beats`, `button/midi-tracks`, `button/inputs`, `button/audio-tracks`, `button/audio-inst`, `button/aux`, `button/buses`, `button/outputs`, `button/user`, `button/shift`, `button/option`, `button/control`, `button/alt`, `button/read`, `button/write`, `button/trim`, `button/touch`, `button/latch`, `button/group`, `button/save`, `button/undo`, `button/cancel`, `button/enter`, `button/marker`, `button/nudge`, `button/cycle`, `button/drop`, `button/replace`, `button/click`, `button/solo`, `button/rewind`, `button/fast-forward`, `button/stop`, `button/play`, `button/record`, `button/up`, `button/down`, `button/left`, `button/right`, `button/zoom`, `button/scrub` |
| `key` | The KV key the control reads and writes, such as `media/program/volume`, `audio/foh/ch/1/fader` or `lyrics/index`. Only a state key; leave it out for a command-only button. |
| `command` | A command (`<extension>.<id>`, such as `lyrics.next` or `rundown.go`) that a button runs when pressed. Only buttons can run commands. |
| `arg` | The command's argument; absent is `null`. |
| `min`, `max` | The value at a fader's bottom/top or a dial's low/high end. Default 0 and 1. |
| `digits` | Decimal places for written numbers and the strip's number, 0 to 6. Default 2. |
| `step` | A dial turn changes the value by this much; default `10^-digits`. |
| `ring` | A dial's LED ring: `bar`, `pan` (−6…+6 mark), or `auto` (pan when `min`…`max` crosses zero, else bar). |
| `write` | `false`: the control only displays the value; moving it changes nothing (for a derived or read-only key). |
| `value` | What a button bound to a `key` writes when pressed. Without it the value toggles (boolean, or non-zero/zero number). |
| `label`, `unit` | Constants for the channel's scribble strip: top line (up to 7 ASCII characters) and the suffix after the value (such as ` dB` or `%`). |
| `show` | Show the value on the bottom line of the channel's strip. On when the binding has a `key`, off for a command-only button unless set. |
| `color`, `inverted` | The strip's background colour (`off`, `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white`) and the X-Touch's inverted colour bit. |

- **Faders** are absolute: a move maps 0…16383 onto `min`…`max` and writes with latest-wins, so a drag never queues.
  Changes of the key move the motor back, except while the fader's touch sensor is held; the motor follows after
  release. A fader whose value is not a number is left where it is.
- **Dials** are relative: each tick adds (or subtracts) `step`, starting from the current number or zero when the range
  contains it. Their ring shows the value.
- **Buttons** with a `key` and no `command` write the key when pressed: the fixed `value` if given, else the opposite
  value. A button with both a `key` and a `command` runs the command when pressed and follows the key with its LED
  (so a command that toggles state lights the button). A command-only button's LED is on while it is held.
- **Scribble strips** belong to a channel 1 to 8. Its owner is chosen from the channel's bindings: the fader first,
  then the dial, then a button (encoder, select, rec, mute, solo, other). A binding with neither `label` nor a shown
  key is skipped. Unbound strips are cleared.
- **Commands** run on press; a failure is an error toast and `event/xtouch/error`, at most once every 5 seconds for
  the same command. Values written to keys whose owner is away also report that event.
- **Keys change anywhere**: a panel, a cue, a Logic rule or another extension changes the bound key and the motor,
  LED, ring and strip follow. The timecode display shows show time (`bus.now()`).
- **Raw input** is published on `xtouch/@in/...` for Logic rules (and the Logic **Learn** contribution): faders as
  0…1 on `xtouch/@in/fader/1` (and `fader/main`), dials as signed deltas on `xtouch/@in/dial/1` (and `dial/jog`),
  buttons as `true`/`false` on `xtouch/@in/button/...`, touches on `xtouch/@in/touch/1` (and `touch/main`). Fader
  positions are passed on at most every 20 ms; where one stopped arrives.

The command `xtouch.refresh` (the header's refresh button) resends every bound fader, LED, ring, strip and the clock,
for a controller that was power-cycled or looked wrong. The queryable `xtouch/@controls` and `xtouch/@commands` are
the suggestions for a binding's `Control` and `Command` fields.

## Limits

- Xctl is Behringer's Xctl SysEx/note protocol as implemented by `xtouch.js`; the scribble strips show 7 ASCII
  characters per line (accented and non-ASCII characters are stripped), and the motor positions use the board's 14-bit
  pitch-bend range (about 12800 is 0 dB on its own fader law).
- Touch sensors are events, not bindable controls. Channel meters are not driven by bindings.
- One controller per show; it must be able to reach the hub machine that leads in UDP port 10111.

## Code

- `xtouch.js`: the Xctl packet codec and board state (`XTouch`, `Colours`, `ButtonState`), with no sockets inside —
  the same import you can use in a script of your own.
- `controls.js`: the control names, note/CC numbers and channel mapping.
- `bindings.js`: pure range, dial, ring, strip and LED math.
- `backend.js`: the UDP socket, the bindings (`xtouch/bind/*`), commands, raw events and status.
- `panels/bindings.js`: the Bindings panel.
- `test/xtouch.test.mjs`: the codec against the Xctl packet shapes; `test/bindings.test.mjs`: the pure mapping;
  `test/xtouch-hub.test.mjs`: a simulated controller on a real hub (needs `cargo dist`).
