# LED processors

Sets up and runs an LED screen on a NovaStar processor (VX400, VX600, VX1000, …) from the panels, in place of SmartLCT or NovaLCT, which
need Windows. A processor is reached over Ethernet or USB. Several can be connected at once.

> **Tried on one real processor so far, a VX600 over USB and Ethernet on macOS, with one receiving card.** It connects, its arrangement is read, and brightness, black,
> freeze and the test pictures are taken and read back. Sending, saving and programming cards were tried on a simulated one only. Before the first show, go through
> [the list below](#to-verify-on-a-real-processor) with a screen that nobody is watching, and keep NovaLCT at hand.

## Setting up

1. Turn the extension on in the Extensions panel.
2. Open the layout **LED screen** and give the processor's address:

   | Address | Reaches it |
   | --- | --- |
   | `192.168.0.10` | over Ethernet, on TCP port 5200 (`192.168.0.10:5201` for another) |
   | `usb` | on the USB port of the machine this extension runs on, when it is the only one there |
   | `usb:USB@1-2` | on that USB port, when there are several (**Find** lists them) |
   | `COM4`, `/dev/cu.SLAB_USBtoUART` | on a serial port: models whose USB port is a serial converter, or RS-232 |

   **Find** asks the networks and the USB ports.

**The USB cable goes to the machine that runs the extension's backend**, not to the one that shows the panel. With several machines in the show,
choose it with **This machine** in the Extensions panel.

What the systems need for USB:

- **Windows:** the processor's USB driver, which comes with NovaLCT or SmartLCT, or Silicon Labs' CP210x driver for models with a serial converter.
- **Linux:** the right to open the device. In `/etc/udev/rules.d/99-novastar.rules`:
  `SUBSYSTEM=="usb", ATTR{idVendor}=="0483", ATTR{idProduct}=="5720", GROUP="plugdev", MODE="0660"`, with the hub's account in `plugdev`; for a
  serial port the account has to be in `dialout`.
- **macOS:** nothing, on Apple Silicon. A Mac with an Intel processor has Ethernet only.

One program at a time holds a USB port, and a VX600 has one Ethernet connection: a new one ends the one before. Close NovaLCT and SmartLCT first.

A VX600 that is set to give Ethernet priority does not answer on USB, although the port is still found. For Ethernet it needs an address in the network of
the machine, which is set on its front panel; **Find** does not see one in another network.

## Making a screen

In the panel **LED screen**:

1. **Add** puts a grid of cabinets of one size on the screen, in pixels. The rectangle behind them is what the processor puts out; for one that does not
   say, give the size of the **Screen** at the bottom. Drag cabinets to their places; they snap to one another (hold Alt to place them freely), the
   arrows move by a pixel, Shift by ten. An irregular screen is made of several grids, or by moving single cabinets.
2. Turn on **Wire**. A pattern button connects everything at once: from the corner with the dot, along rows or columns, in a snake or every line the same
   way, each port up to 650,000 pixels, what it carries at 60 Hz and 8 bits. Drag to select
   some first, and only those are wired, at the end of the chosen port. By hand, press the cabinets in the order the cable goes. The broken link
   disconnects the selected ones, or all. A cabinet says its port and its place in the cable, `2·5`,
   counted from 1 as NovaLCT does.
3. **Send**. The processor uses it at once, but forgets it when it is switched off. The arrangement it had before is kept as a file in
   `files/novastar/arrangements`, which **Open an arrangement** and NovaLCT read.
4. **Labels** makes each cabinet show its port and place, and **Identify** blinks one: see that they are where the picture says.
5. **Save** keeps the arrangement and the settings of the cards in the hardware, over a power-off. It sends first what was not sent.

The screen need not be finished: cabinets without a cable are not sent, and cards that do not answer are named and left out. **Send** again when they are
connected, because each card is told its own size.

**Receiving cards** know which panel is on them from a cabinet file (`.rcfgx`), which the panel's maker supplies. **Cards** in the header sends
it to the selected cards or to all, and saves it in them. For a card that replaces a broken one, **Copy from the selected card** makes such a file from
a good one of the same kind.

> The wrong cabinet file makes a panel dark or garbled until the right one is sent, and may drive it in a way it is not made for. Try it on one card first.

**Stats** checks the receiving cards and writes in each cabinet how warm its card is, its voltage and the bit errors of its cable, as the cards answer. The values are those of the
check, at the time at the bottom; the button beside it checks again.

## The layer on the screen

A VX processor scales its input. The rectangle behind the cabinets, with the dashed edge, is where it puts it: a cabinet
outside of it stays dark. **Layer** has its position and size in pixels. **Fit** puts all cabinets
inside the input, **Fill** shows the whole input on the cabinets, **Stretch** gives it their shape, and **1:1** makes the output as large as the input, from
the top left corner; the nine buttons align it. The processor does not tell how large its input is: give it in **Input** when it is not 1920 × 1080. This
is layer 1, and it changes at once, without **Send**, for the cabinets as they are drawn; when those were changed, send them too. It is a parameter too
(`novastar/<id>/layer`), for cues.

## In a show

The header of the panel has a button each for the brightness, for freeze and black, for the presets of a VX and for the test pictures; it says how it is. All but the presets are
parameters (`novastar/<id>/brightness`, `/display`, `/test`, `/labels`), so cues, Logic, OSC and MIDI set them. **Black** and freeze are done by the receiving
cards, whatever the processor plays; a VX does them itself when no card answers. Brightness, labels and the plain colors need a card that answers.

The show check of the Rundown says when a processor is away, cards did not answer the last check, a test picture or the labels are still on, or an
arrangement was not sent or not saved.

## What it does by itself

Nothing. Connecting only reads. When a processor comes back, nothing that was set meanwhile is sent to it; a set while it is away is refused.
Every four seconds a card, and a VX itself, is asked what it shows, so black, freeze or a test picture chosen on the front panel appears. The arrangement is read on connecting and with **Read
the processor**.

## Limits

- **Inputs** cannot be switched. The published tables contradict one another, and a real VX600 has a source code for layer 1 (`0x11` at `0x13020014`) that is in none
  of them: a wrong one would put another source on the screen. Reading that code while the inputs are switched on the front panel would tell them. Presets, which can contain an input, are recalled.
- **Layers 2 and 3**, and which part of the input is shown, are set on the processor. Whether the place of the layer outlasts a power-off is not known.
- **Grid, crosshatch, chess and presets** are commands of the VX family. The pictures were tried on a VX600; the presets are documented for the VX600 and VX1000. For the VX400 both are assumed.
- **Several screens** on one processor are shown as one arrangement, and sent as one.
- **Redundant ports** that are set in the processor stay as they are, and cannot be set here. Neither can calibration, or cards that need an `.ncp` file.
- A processor whose stored arrangement cannot be read says so. Its brightness and test pictures work, but it cannot be sent one.

## To verify on a real processor

- [x] Ethernet on a VX600: it is found, connects in 0.2 s, its arrangement is read, and the controls work.
- [ ] The arrangement is the one that NovaLCT shows.
- [x] USB on a VX600 with macOS: a native port (`usb`). It connects in 0.2 s and its arrangement is read (32 cabinets).
- [ ] USB: other models, Windows and Linux, and that a pulled cable is noticed.
- [x] VX600: grid, crosshatch, chess, freeze and black by the processor are taken and read back.
- [x] VX600: position and size of the layer are taken and read back.
- [ ] That these look right on the screen.
- [x] VX600: a receiving card answers and the check finds which are missing. For a port with nothing on it the processor says "unknown command".
- [x] VX600: a card takes brightness, black, freeze and each of its test pictures, and says so.
- [ ] The labels. The card tried does not say whether it shows them, so the panel shows what was last set.
- [ ] More than one card, and more than one port.
- [ ] Send: the picture is where it should be, also with an irregular arrangement.
- [ ] Save, then switch the processor **and** the panels off and on: the arrangement and the cards' settings are still there.
- [ ] NovaLCT reads the arrangement that was saved here.
- [ ] A cabinet file on one card, and **Copy from the selected card** on another.

## Files

`link.js` is Ethernet, USB and serial, `processor.js` one processor, `backend.js` all of them, `layout.js` the arrangement and wiring (also in the
panel), `live.js` the controls for the show, `models.js` what models can do. The protocol is a library: [THIRD_PARTY.md](THIRD_PARTY.md). `test/fake-processor.mjs` is a simulated processor.
