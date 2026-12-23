# OSC (Open Sound Control)

Connects the studio with everything that speaks [OSC 1.0](https://opensoundcontrol.stanford.edu/spec-1_0.html) over
UDP: QLab, TouchOSC, Companion, show controllers, consoles. A message sets a value, runs a command or starts a Logic
rule; a cue or a rule sends messages to devices. OSC is a standard those programs already have, so none of them needs
anything of ours. This extension carries messages and maps nothing: Logic converts and decides, the Rundown sends.

It is off until somebody enables it in the **Extensions** panel. **OSC has no authentication:** like the REST API, the
port takes orders from every device on the network, so keep it on the show's LAN.

## Receiving

Send to UDP port **9000** of any machine of the show. The panel shows the ports and what arrives.

| Message | What it does |
| --- | --- |
| `/set/<key> <value>` | Sets a value, as its owner accepts it: `/set/lyrics/index 3` |
| `/command/<extension>/<command>` | Runs a command: `/command/lyrics/next`. An argument is the command's argument |
| any address | Is published on `osc/@in/<address>` for Logic: `/1/fader1 0.5` is `osc/@in/1/fader1` |

- **Every** message is published on `osc/@in`, also the first two kinds. **Learn** in a Logic rule takes the address of
  the button or fader that is moved; it leaves the first two kinds out, since they act already.
- **Buttons.** A surface sends 1 when a button is pressed and 0 when it is let go. A command that takes no number runs
  on the press and ignores the 0; one that takes a number or a switch gets both. In a Logic rule both are messages: add
  the condition `= 1`, or let the button send nothing on release.
- **Values.** No argument is `null`, one is the value itself, several are a list; a blob is a list of bytes when it is
  beside others. A float32 is rounded to the shortest number that is the same float (0.825, not 0.82499998).
- **Faders** are passed on at most every 20 ms, and where one stopped always arrives. Whole numbers are never held back.
  A position is a message of numbers of which one has a fraction.
- **Bundles** are taken apart and carried out in order, on arrival: their time tag is ignored, since OSC does not say
  whose clock it is.
- An address with characters that OSC reserves for patterns (`* ? # [ ] { }`), with a space or with an empty part is
  ignored, with a line in the log.

What a message could not do (no such command, nobody owns the key, the owner refuses the value) is an error toast and
`event/osc/error`, the same one at most every 5 s.

## Sending

A **device** is a name, an address with a port, and the **machine** that reaches it. Only that machine sends to it.

- **From a cue:** the *OSC message* item runs `osc.send` with the device, the address and the arguments. The cue shows
  an error when the message could not be sent. UDP does not tell whether it arrived.
- **From a Logic rule:** a target `osc/@out/<device>/<address>`, for example `osc/@out/ipad/1/fader1`, sends each value
  written there. A list is several arguments. Faders are thinned out here too.
- **A control in somebody's hand:** a value for an address that the same device sent less than 250 ms ago waits until
  the hand rests, so a motor fader does not pull against the finger; then the newest value goes.
- **Types.** Whole numbers are sent as int32, others as float32, `true` and `false` as 1 and 0. A device that takes only
  floats gets them with **Numbers: Always float**; a single message can name its types (`"types": "fT"`).
- Messages leave from the port the machine listens on, because many devices answer to where a message came from.

## One instance per machine

The manifest says `"instances": "agent"`: a port belongs to a machine, so every machine that has the extension on its
launch list listens for itself, with no leader. Another port for one machine is a document of the show:

```
config/agent/<machine>    { "config": { "osc": { "port": 53000 } } }
```

`host` beside `port` binds one network interface. A port another program holds is shown in the panel and in the show
check, and tried again every 5 s; sending works meanwhile. If two machines get the same message (a broadcast), it
counts twice, so point a controller at one of them.

The Rundown's show check (✓) reports a machine that does not listen, and a device without an address or with a name
that cannot be found.

## State and API

| Key | Meaning |
| --- | --- |
| `config/osc/<id>` | A device: `{ name, machine, host, port, numbers }`; saved with the show, written by the panel |
| `osc/<machine>/status` | `{ state: "listening" \| "error", port, error? }`; not saved |
| `osc/@in/<address>` | Stream: what is received |
| `osc/@out/<device>/<address>` | Stream: what is to be sent |
| `osc/@command/send` | `{ device, address, args?, types? }`; replies when it is sent. `offline` when the device's machine does not answer |
| queryable `osc/<machine>/@check` | What this machine could not do now |

## Code

- `backend.js`: the socket, the devices, the two addresses that act.
- `values.js`: how addresses, arguments and values correspond.
- `sdk/node/pace.js`: how often a fader is passed on, and what waits for a hand; shared with [midi](../midi/README.md).
- `sdk/node/osc.js`: the packets, shared with the X32 driver of [audio](../audio/README.md).
- `test/values.test.mjs` needs no hub; `test/osc.test.mjs` runs hubs and devices on loopback; `test/osc-panel.test.mjs`
  opens the panel in a browser.
