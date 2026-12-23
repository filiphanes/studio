# Audio

Control of mixing desks, several at once: a mixer, a channel, an effects, a spectrum, a routing and a mute panel, graphic equalisers, tap tempo, own layers, monitor mixes for the musicians' own devices, copying and presets of channels and effects, and the desk's scenes, mutes and faders in rundown cues. The panels are the same for every make.

| Desk | Over | What it gives |
| --- | --- | --- |
| Behringer WING | TCP 2222 | everything below |
| Behringer X32, Midas M32 | UDP 10023 | everything below; **By group** is not told apart |
| Behringer X-Air (XR, X), Midas M-Air (MR) | UDP 10024 | the same, but meters only for inputs, buses and main |
| Allen & Heath SQ-5, SQ-6, SQ-7 | TCP 51325 (MIDI) | mutes, levels, pan, assignments, scenes by number. Its protocol has no names, colours, meters, solo, preamps, processing, effects or routing, and it cannot be found by **Find** |
| Playout, a mix of this hub | the hub itself | each layer's sound as a strip: name, level, mute, meter, gate, dynamics, equaliser, and the main with its loudness processing. No buses, sends, pan, solo, effects, routing or scenes. See [Playout as a desk](#playout-as-a-desk) |

The mixing desks have been tested against simulated ones only. Read [Not verified on hardware](#not-verified-on-hardware) before the first show.

## For operators

1. Turn on **Audio** in the Extensions panel. It is off by default.
2. Open the **Audio** layout. While there is no desk, each panel asks for its make and address. **Find** looks for desks on every network of the hub's machine, and only when it is pressed.
3. On a WING, remote control must not be locked (Setup, Remote). A locked desk is shown, but not changed.
4. The mixes of Playout are in the same form, under **Mixes of this hub**. A press on one adds it as a desk.
5. For another desk, choose *Add a desk…* in the menu beside the desk's name, in any of the panels.

**Several desks.** All of them stay connected, for example a WING for the room and a mix of Playout for the stream.

- The first list in a panel's header says which desk it shows, and the layout keeps that choice. Two Mixer panels side by side are two desks at once.
- A press on a strip's name takes the Channel panel to that strip's desk.
- Layers, VCAs, links and scenes belong to one desk. Presets are for all.
- A desk that does not answer holds up no other.
- The menu beside the name renames a desk, gives it another make or address, or removes it with its layers and VCAs (a hold). Nothing is sent to a desk by that.
- One desk cannot be added twice, since two connections would work against each other.

**Mixer.** Banks of strips, with the main fader always on the right.

- A fader moves from where it stands: pressing it changes nothing, wherever the press lands. Shift is ten times finer. Several faders can be held at once.
- The level under a fader takes an exact value.
- The mute button shows the state, not the action: **On** passes sound, **Muted** is muted on the strip itself, **By group** is muted by a mute group or a DCA (WING only), **Layer off** is a layer of Playout that is switched off.
- The list before the banks turns the faders into sends to one bus, effect send or matrix. The panel then says so in a bar, the fader caps take that mix's colour, and the fader on the right is the mix's own.
- A press on a strip's name selects it, and the Channel panel follows.

**Layers.** The layer button in the header makes a bank of your own: press strips in the order they should stand, of any kind. A layer can belong to a bus. Its faders are then that bus's sends, so it is one musician's monitor mix. A layer has strips of one desk and is the same on every screen, and each screen remembers which one it shows. One that somebody adds leaves the faders of the others as they are.

**VCAs and linked faders.** Every desk gets eight VCAs from here, the last bank of the Mixer (also under the layers button). A VCA is a DCA of this app: one fader and one mute for any strips, also buses or the desk's own DCAs.

- A press on a VCA's name shows who is in it. Press the strips, give it a name, then **Done**. This changes no level.
- **It moves its members' faders**, which a DCA of the desk does not. It remembers each one's own level, so a VCA pulled to −∞ and back gives the same mix again, also when the hub was restarted in between.
- **Link faders:** a member moved here, by a fader or a cue, takes the others along by as many dB. A strip can be linked in one VCA only. Mutes are not linked; the VCA's mute is for all.
- A member moved on the desk itself moves nobody else. It has another level of its own from then on. A copy, a preset or an undo also changes only its own strip.
- **A mute opens only what it closed.** A strip that was muted before stays muted.
- **After a scene that moves its members, a VCA is at 0 and open again**, and nothing is sent. The same goes for members moved while the desk was not connected.
- **Link sends** does the same for the members' sends, to each bus, effect send or matrix by itself: with the drums linked, raising the kick in the singer's mix raises all the drums there and nowhere else. It is a switch of its own beside **Link faders**, and moves levels only, not on or off. A VCA's own fader does not touch sends.
  - A send that is off stays off, and comes up alone. After all were pulled to −∞ here, moving one of them up brings the balance back, until the hub restarts, a scene is recalled or the members change.
- **Links are for the engineer's panels.** The Monitor mix panel, and so a musician's device, follows none of them: a musician raises their kick alone, and their bus's own level moves no other bus. The engineer's next linked move keeps the balance the musician left.
- A strip shows its VCAs beside its number (`V1`), with a chain when linked. With the faders as sends, only the VCAs that link sends are shown.
- **Raised alone:** while a linked group is at −∞, a member raised by itself does not bring the others back. The VCA's fader does.
- If the desk refuses one member, the message names it and the VCA keeps showing its last level or state. Setting it again puts all of them right.

**A musician's own device.** Show the layer that belongs to their bus, then *Give to a musician…* in the layers menu. They scan the code, or open the copied link, on a phone or tablet in the same network. The page has that one mix: the send of each of its strips, on or off, and the bus's own level and mute. It has no solo, scenes, other mixes or main mix, no menus, and no command keys. If the hub's machine is in several networks, choose the musician's under the code.

- What the engineer changes in the layer shows on the device at once. If the layer is deleted or no longer belongs to a bus, the page says so and has no faders.
- *Add to Home Screen* makes it open without the browser's address bar.
- It keeps people where they belong; **it is not a security barrier**. The hub has no passwords, so somebody who types its address opens the full interface. Keep the audience's Wi-Fi off the hub's network.
- The same mix can stand in any layout as the **Monitor mix** panel, which offers those of every desk.

**Channel.** Everything about the selected strip that the desk has: input, filters, gate, dynamics with what each takes away, equaliser, sends, DCAs and mute groups, and more under the closed headings. Drag a band in the curve for frequency and gain; its Q and type are below. **48 V** needs a hold, both ways. The curve is a drawing of the settings, not a measurement; **Spectrum** puts one behind it (below).

**Effects.** A button for each of the desk's effect units, with what it holds and the strips it is inserted in. A press opens it, and a press on a strip's name selects that strip for the Channel panel.

- **Another model** is chosen in the list and loaded with a hold, because the running effect and its settings are gone then.
- **A graphic equaliser** has a fader for each band. Like the mixer's, a band moves only from where it stands, and several can be held at once; Shift is ten times finer. **0 dB** sets the chosen band, *Hold for flat* all of them, and *Hold to bring back* undoes that until a band is moved.
- **Tap**, beside a delay's time, sets it in the tempo of the song from the second tap on, and shows the tempo. Up to nine taps are averaged; two seconds without one start anew. Where a beat is longer than the delay can be, it is halved until it fits, and the button says so (`1/2`). It works by touch, mouse and Enter. A delay whose time has no unit, such as the WING's OilCan and BBD, has no Tap.
- A dual effect has its sides A and B apart.
- **Meters:** each unit's button has a bar of what comes out of it. The open one shows left and right (A and B) of what goes in and comes out. Below them is the gain reduction of its dynamics, by side or band. On the X32 and X-Air: Precision Limiter, both Combinators, both De-Essers, and the Fair, Leisure and Ultimo Comps. On a WING: the limiter (`LIMITER`) and the Combinator (`C5-CMB`). An X32's or X-Air's Combinator sends it only while its own **Meter** is on *GR*; the panel says so otherwise.
- The copy button works as in Channel: this effect, or a preset, onto other units. What feeds a unit is never copied.
- The names of an effect's settings are the desk's own, in English.

An X-Air has a graphic equaliser in every bus and the main mix too. It is in the Channel panel, and works when the equaliser's mode is **GEQ** or **TEQ**; the one that is not heard is drawn faint.

**Spectrum.** What the desk's own analyser hears. Choosing what it listens to changes no sound, but it does so for everybody: a desk has one analyser.

- The readout names the loudest band, or the one under the finger. **Peaks** keeps the highest level of each band, to find one that rings. **Follow** listens to whichever strip you select.
- *Tap*, detector and decay are the desk's own settings.
- **History** shows the last 30 seconds below the spectrum, the newest at the top: the lighter, the louder, as the edge of the plot above shows. A tone that rings stands out as an upright line. The finger or mouse there reads the frequency, the level and how many seconds ago. A light line across marks where another source began, and an empty stretch is time nobody was watching. It begins when it is switched on.
- **Behind the equaliser.** The button **Spectrum** in Channel, and under a graphic equaliser, draws the same behind the curve or the bands, and asks the desk for that strip. While it is on, opening another strip asks for that one. When the analyser listens to something else, because of a colleague or the desk's own screen, the button names it and nothing is drawn: a spectrum is never shown behind another strip's curve.
- An SQ does not give access to one.

**Routing.** What each output of the desk gets, and on an X32 also the blocks behind its inputs, AES50 ports and card.

- Choose a group of outputs, then an output, then its source. Strips are shown by their names. *Tap*, phase and delay are there where the desk has them.
- **Nothing is sent as you choose.** Changed outputs are marked, with what the desk has now beside them. *Hold to send* sends the changes of the group on show, *Discard* drops them, and *Hold to undo* puts back what those outputs had. Choices are gone when the panel is closed or shows another desk.
- *Continue down* puts the next sources on the next outputs: with bus 1 on output 5, bus 2 on output 6 and so on.
- *Second set of inputs* is the desk's own switch for a virtual soundcheck: on an X32 the blocks for playback instead of those for recording, on a WING the alternative source of every channel. **It takes the stage away from the mix**, so it waits for the hold too.
- On a WING an output that gets another group and number is off for the moment between the two, so it never passes a signal nobody chose. If the connection breaks just then, it stays off.
- What a channel gets is in the Channel panel, under *Source*.

**Copying and presets.** The copy button in the Channel panel's header turns the panel into a copy view.

- *From* is the strip shown, or a preset. *What* starts with filters, gate, dynamics and equaliser; gain, sends, groups, fader, name and delay are there to add. *To* is any number of strips. Then hold the button.
- *Save as preset…* keeps the chosen parts under a name. Presets belong to the show, for every desk and every station.
- **Undo** puts back what the strips held before the last copy, also with a hold. It is gone when the panel is closed or shows another desk, and it does not know what was changed by hand in between.
- 48 V, mute, solo, the input patch and inserts are never copied.
- A preset from another make works as far as the desks agree. What this desk does not have, or not in that range, is left out and named, never bent to fit.

**Mutes.** Mute groups, DCAs and the VCAs that have strips as large buttons, for a tablet or a second operator.

**Scenes** are in the header of Mixer and Mutes. They need a hold, because a scene moves everything at once. An SQ gives no list, so its scenes are recalled by number.

**In a rundown**, a cue can recall a scene, put a preset on a strip or an effect unit, set a mute group, a mute or a fader. Each has a field for the desk: a new cue is for the first one, and a scene or preset that names none is too. A new mute, mute group or fader cue has no strip or group chosen, and a fader no level: it is marked ⚠ and does nothing until you choose them. A fader jumps to its level: there is no fade. A cue that runs while the desk is away fails, and is not caught up later.

When the desk is lost, the panels say so, keep the last known levels on show without meters, and take no input until it is back.

**Not here yet**, compared with an app such as Mixing Station: one tap for several delays, linking anything but levels, and a layer or a VCA with strips of two desks.

### Playout as a desk

The sound of a Playout channel is mixed in the GStreamer engine. Added as a desk, it has a strip for each layer, by the layer's number, and the main is the whole channel. Mixer, Channel, own layers, VCAs, linked faders, copying, presets, and mute and fader cues work on it as on any desk.

- **Beside a mixing desk:** both are controlled at the same time (*Several desks*, above). Each mix of Playout is a desk of its own.
- Strips come and go with the layers. A VCA, an own layer or a cue keeps a strip whose layer is gone, and works again when the layer is back.
- The faders, mutes and processing are Playout's own, so its Audio panel and Inspector show the same values, and a change there shows here.
- **A mute silences the layer and leaves its picture.** **Layer off** means that the layer itself is switched off in Playout, picture and sound; a strip cannot switch it on.
- A strip's name is the layer's label. The main is named by the channel, in Playout's Channels.
- The gate and the compressor do nothing when they are first switched on: the gate's range starts at 0 dB, the compressor's ratio at 1.
- Loudness processing on the main brings the whole channel to a standard, such as EBU R128.
- The layers a stinger plays on (2000 and up) have no strip.

## Design

- **The desk is the truth.** On every connection its state is read and published. Nothing kept here is ever sent to a desk that comes back, since a level that jumps in a room is dangerous. The mirrored keys are not persisted, and a set without a connected desk is refused (`offline`), as is one while remote control is locked (`busy`). A value outside the desk's range is refused, never clamped.
- **A desk is a channel**, as a mix is in Playout: `channel/audio/<desk>` is its name, make and address, and everything of it is under `audio/<desk>/…`. `desk.js` is one connected desk and knows of no other; `backend.js` is the set of them, and what they share: finding, presets and commands. Sets are taken in one line for each desk (`params.lanes`), so one that is silent keeps only its own waiting.
- **One vocabulary.** `audio/foh/ch/1/fader` is dB on every desk, `audio/foh/ch/1/mute` is true when muted. A cue, a Logic rule or a layer keeps working when the desk is replaced by another make, as far as the new one has the strip.
- **The desk describes itself.** The driver publishes `audio/<desk>/about`: which strips there are and what each can do. The panels draw that and have no code for a make.
- **A panel shows one desk at a time**, and all it has of it is one view (`deskPanel` in `lib/ui.js`, `ctx.openView`). Another desk is another view, so a fader that is still held can write to neither.
- **One writer per key.** A panel or a cue asks for `set/audio/…`; the backend writes to the desk, and the key takes the value the desk answers with. A change on the desk's surface arrives the same way.
- **Drags are latest-wins.** A panel has one request per key under way and keeps only the newest value behind it. A fader under a finger ignores what comes back until it is released, then shows what the desk holds.
- **Many settings at once are one request**, `audio/<desk>/@apply`: a copy, a preset, a cue and an undo are the same operation with other values. `lib/parts.js` lists what may travel, so a parameter nobody thought of stays where it is. Only what differs is sent: switches that go off first, then a processor's model, then its values, and switches that come on last.
- **An effect unit is opened like a strip** and is not one: `rack/<n>/model` under the desk's keys is always mirrored, `rack/<n>/par/…` while somebody has it open or a cue sets it. A graphic equaliser is any set of parameters named `geq/<Hz>`, so the panel knows no model.
- **A VCA is a strip like any other**, `vca/<n>`, which the backend adds to what the driver says the desk has; so the mixer, layers, mutes and cues need nothing of their own for it. Linking is a switch of a VCA, one for faders and one for sends, not a second mechanism. Linked sends to one bus are a VCA whose level nobody sees, made when the first of them moves. A member's fader is always worked out as its own level plus its VCAs' (`lib/vca.js`), never as a step from where it is, so a long drag does not drift. The own levels are saved as `audio/<desk>/balance`.
- **A group of outputs is opened the same way**, as `patch/<n>` with a parameter for each socket (`to/5/source`; `to/5/group` and `to/5/input` on a WING). A source that is a strip is that strip's address, so the panel can name it. The panel keeps its choices to itself until they go out as one `@apply`, whose answer holds what those outputs had.
- **Small KV.** What the mixer shows is always mirrored. The rest of a strip is loaded while a view holds the token `audio/<desk>/@open/<kind>/<n>/<view>`, with its definitions as `audio/<desk>/def/<kind>/<n>`, and goes three seconds after the last view closed.
- **Meters are a stream**, `audio/<desk>/@meter`, asked of the desk only while a view holds `audio/<desk>/@watch/<view>`. The effect units' are another, `@fxmeter` with `@watchfx/<view>`, so the mixer does not pay for them. Levels that stand still are sent once a second.
- **The spectrum is the desk's work.** The hub calculates nothing: `audio/<desk>/@rta` carries a byte per band, about 2 kB a second, only while a visible panel holds `audio/<desk>/@watchrta/<view>`, and once a second when it does not change. A panel draws a frame as one path when it arrives and has no timer of its own. Measured with a simulated X32 on an Apple laptop, one viewer cost 1 % of a core in the hub and its backend and 0.4 % in the page's script; a hidden panel costs nothing.
- **The history is made in the panel** from the frames it gets anyway (`lib/spectrogram.js`): a row for a tenth of a second, with the loudest of each band in it. A row is drawn once, and the picture moves down by a copy within its own small canvas. It took the page's script from 0.3 % to 0.5 % of a core in the same measurement.
- **A musician's set is another request**, `audio/<desk>/@alone` with a parameter and a value, which takes no link along. Everything else about it is as in any set.
- **The analyser is opened like an effect unit**, as `rta/1`: `source` is what is set, `now` what the desk listens to in truth, where it says so. That is asked for once a second, because the desk's own screens move it.
- **Playout is a driver, not a second mixer.** `drivers/playout/` keeps nothing: it reads Playout's keys and asks for changes with the same `set/playout/…` requests as Playout's panels, so Playout stays the one writer. Ranges and choices come from Playout's schemas in the catalog. It is the only driver that uses the bus, and Audio does not need Playout to be there.
- **A desk may change its strips.** The driver then gives a new `desk` and emits `'desk'`; the panels keep the strips that stayed, so a fader under a finger is still held. `numbers` in `about` lists strips that are not simply 1 to *n*.

| File | |
| --- | --- |
| `lib/model.js` | strips, names, units, fader scale, meter and spectrum frames: what is the same for every desk, pure |
| `drivers/index.js` | the list of drivers, and what a driver must do |
| `drivers/table.js` | for desks with a fixed parameter list: reading, writing, asking again |
| `drivers/wing/`, `drivers/osc/`, `drivers/sq/` | one protocol each; X32 and X-Air share `osc` |
| `drivers/playout/` | a mix of Playout: which of its keys and fields are which parameters of a strip |
| `backend.js` | the desks there are, discovery, commands, presets |
| `desk.js` | one desk: mirror, sets, scenes, meters, spectrum, reconnecting |
| `drivers/osc/effects.js` | the 61 effect models of the X32 family, and what their numbered values are |
| `drivers/osc/reduction.js` | the gain reduction of twelve of them: which words, which scale |
| `lib/unit.js` | one strip or effect unit opened: its definitions, values and forms |
| `lib/geq.js` | the graphic equaliser |
| `lib/spectrum.js` | the spectrum: its frames, the canvas, and what stands behind an equaliser |
| `lib/spectrogram.js` | the history below it: its rows, pure, and their picture |
| `lib/tap.js` | a tempo out of taps, pure, and its button |
| `lib/vca.js`, `vcas.js` | the balance under the VCAs, pure; and their keys, sets and memory in the backend |
| `lib/vca-edit.js` | who is in a VCA |
| `lib/patch.js` | what an output can get and gets now, pure |
| `lib/fader.js`, `lib/strip.js`, `lib/ui.js`, `lib/eq.js`, `lib/layers.js` | what the panels share |
| `lib/parts.js`, `lib/copy.js` | what of a strip can be copied, and the copy view |
| `lib/share.js`, `lib/qr.js` | the link and code for a musician's device |

**Another desk** is another driver: the interface is in the header of `drivers/index.js`. Add it to `DRIVERS`, its name to `MAKES` in `lib/model.js` and its type to `channel/audio/*` in the manifest. Write it from the maker's document, with a simulated desk beside the tests.

## Protocols

### WING

From "WING Remote Protocols", V3.0.5-1, the native binary protocol. That document is the reference; this is what is used of it.

- **Find:** the text `WING?` to UDP 2222; a desk answers with its address, name, model, serial number and firmware, separated by commas.
- **Connection:** TCP 2222, up to 16 clients. It carries channels: `df d1` selects channel 2 (parameters), `df d3` channel 4 (meters). A data byte `df` that would read as such a mark is followed by `de`. The desk closes a connection that is silent for 10 seconds; this one asks for something every 2.5.
- **Parameters** form a tree. Each has a 32-bit address. `d7` and an address selects one, `dd` asks for the definitions of a node's children, `dc` for a value. `de` ends an answer. Reports of changes arrive without being asked for.
- **Values** are typed by their first byte: small integers and short texts in one byte plus data, 16- and 32-bit integers, floats. Definitions carry name, type, range, unit, choices and whether it is read-only.
- **Effects:** `/fx/1` to `/fx/16`. A change of `mdl` gives the node other parameters, which are asked for again. The bands of its graphic equalisers are named by their frequency (`1k25`).
- **Routing:** `/io/out/<group>/<n>/grp` and `in` name an output's source, `/io/altsw` switches every channel to its alternative source. The definitions allow 1 to 64 in every group, so how many there are is taken from the document's tables.
- **Meters:** the client names a UDP port and the strips it wants. The desk sends words of 1/256 dB until 5 seconds after the last renewal; this one renews every 2. Gain reduction is the exception to the 1/256 dB: 256 is 60 dB for the standard gate and 20 for most other models, so it is read by the model that runs there. Each collection has an id of its own; the spectrum (`aa`, 120 words) is a second one on the same port.
- **Analyser:** `/cfg/rta/rtasrc` takes 0 for none or the number of a strip, counted through channels, aux, buses, mains and matrices; `$src` says which one it is.
- **Scenes:** `/$ctl/lib/$actionidx` takes the number, `/$ctl/lib/$action` the verb (`GO`, `GONEXT`, `GOPREV`).

### X32, M32, X-Air, M-Air

From [Patrick-Gilles Maillot's pages](https://sites.google.com/site/patrickmaillot/x32): "Unofficial X32/M32 OSC Remote Protocol", and the X-Air parameter list 1.14 amended by Dave Meadowcroft. The layout of the X-Air's meters was checked against [DigiMixer](https://github.com/jskeet/DemoCode). Neither is the maker's own document.

- **OSC over UDP.** The bare address asks, the address with a value sets. A float is a position from 0 to 1 on its parameter's scale; the scales are in `drivers/osc/layout.js`.
- **Reports:** `/xremote`, sent every 8 seconds, makes the desk report what others change. It does not report our own sets, so each is read back.
- **Lost datagrams:** every question is asked again when no answer comes. A lost report of a change on the desk's surface is not noticed until the parameter is read again.
- **Preamps:** gain and phantom power belong to the preamp a channel is patched to, so that is looked up first, and again when the patch changes.
- **Effects:** `/fx/1/type` is the model's number, `/fx/1/par/01` to `64` its values, whose meaning depends on the model. Ranges and steps are the X-Air list's, choices the X32 document's; the two agree on all but a few lower limits. The X32's units 5 to 8 take only the models made for inserts and number them differently. What Stereo Pitch, Dual Pitch and the M/S compressor have differs between the documents, so each desk follows its own.
- **Routing:** `/outputs/…` on the X32 and `/routing/…` on the X-Air take the number of a source in one long list. The X32 also moves signals in blocks of eight or four, `/config/routing/…`, or one by one, `/config/userrout/…`; a change there can put another preamp behind a channel, so the preamps are looked up again.
- **Meters:** `/meters` with a table's number, renewed every 8 seconds. What an effect's dynamics take away is in ten words for each unit, in `/meters/14` (X32) and `/meters/3` (X-Air); `drivers/osc/reduction.js` has which and their scales.
- **Spectrum:** table 15 on the X32 and 4 on the X-Air, a hundred words of 1/256 dB, ten to the octave. The source is `/-prefs/rta/source` on the X32, where `/-stat/rtasource` says what it is in truth by another count, and `/-stat/rta/source` on the X-Air.
- **Scenes:** `/-action/goscene` with 0 to 99 on the X32, `/-snap/load` with 1 to 64 on the X-Air.

### SQ

From Allen & Heath's ["SQ MIDI Protocol", issue 5](https://www.allen-heath.com/content/uploads/2023/11/SQ-MIDI-Protocol-Issue5.pdf), for firmware 1.5. Its parameter tables are formulas in `drivers/sq/index.js`.

- **MIDI over TCP:** a parameter is an NRPN number, a scene a bank and program change.
- **Two settings of the desk change what the messages mean**, and neither can be asked for (Utility, General, MIDI). The MIDI channel is found by asking on all sixteen. The fader law is found from the levels: only the linear one uses the low bits. Until some level is up, no level is shown or set.
- **Groups** share twelve mixes with the buses, so group *n* has sends to buses 1 to 12 − *n* only.
- The document's example for −12 dB does not match its own table. The table is followed.

## Not verified on hardware

Nothing here has run against a real desk. The simulated desks (`test/fake-*.mjs`) follow the documents; where those are silent, both they and the drivers are assumptions.

**X32, M32, X-Air, M-Air:**

1. **How fast questions may come.** Reading a desk is thousands of small datagrams. One that drops many would be slow to connect, or time out.
2. **After a scene** everything is read again. How long the desk needs before it answers with the new values is a guess.
3. **Which parameters a model really has:** XR12, XR16 and X18 are treated as an XR18, X32 Rack, Core, Compact and Producer as an X32.
4. **Preamps** behind user routing or a stage box, and channels patched to something that is no preamp.
5. **Meters:** the order of the tables, and the X-Air's most of all. Effect units: that `/meters/9` (X32) and `/meters/3` (X-Air) go unit by unit, inputs before outputs. What the ten words of their state mean is in no document: it is taken from how the Mixing Station app reads them, never measured. Least certain are the needles of the Fair and Ultimo Comps near 20 dB, and which of a De-Esser's bands is the low one. On the X-Air, that `/meters/6` has the channels' gates, their dynamics, the buses' and main's, in that order.
6. **The number of clients:** the desks serve only a few at once. A tablet app beside the hub counts as one.
7. **Scene numbers** when the desk's scene page shows cues or snippets.
8. **Effects:** the order of the numbered values, above all in Stereo Pitch, Dual Pitch and the M/S Fair Comp, and how long a desk needs after another model: its new values are read a tenth of a second later.
9. **The X-Air's bus graphic equaliser:** the list gives the bands as `20..20k`, and the spelling between is assumed (`31.5`, `1k25`). A band the desk does not know is shown faint and takes no input.
10. **Routing:** the order of the sources in every list, and that outputs a smaller X-Air lacks simply do not answer: those are not shown.
11. **Spectrum:** that `/-prefs/rta/source` moves the X32's analyser while an equaliser screen is open on the desk, that the X-Air's bands are the X32's, and whether `/-stat/rtasource` follows at once.

**SQ:**

1. **Many faders at once:** a VCA sets its members eight at a time and waits for each. How smooth a drag of a large one is over the SQ's MIDI is unknown.
2. **Finding the MIDI channel and the fader law.** A wrong law would set wrong levels: before anything else, compare 0 dB and −10 dB with the desk.
3. **Whether the desk reports changes** made on its surface for every parameter, and in both laws.
4. **What a scene recall answers.** The document names nothing, so the number shown is the one asked for.
5. **Firmware** later than 1.5, and how many MIDI connections the desk takes.

**WING:**

1. **What a set answers.** Each set asks for the value back at once, and again 0.1 s later if it is still the old one. A desk slower than that gives a "did not take it" message for a set it did take.
2. **Matching answers to requests.** Answers carry no number, so they are matched by order and address, with up to 64 requests under way. A desk that answers out of order or drops requests under load would give timeouts and reconnects.
3. **A desk busy for more than 2 seconds**, for example while loading a show, is taken for lost: panels lock and reconnect. No value is sent by that.
4. **Scenes:** that the number counts from 1, that the verbs act on the open show, and that the list is the choices of `$scenes`. Recall a harmless scene first.
5. **Reading everything at once** (`dc` on the root) is not in the document, another control program does it. If the desk gives too little, each parameter is asked for by itself, which is slower. How long either takes is unknown.
6. **Phantom power and gain** (`$vph`, `$g`): when the desk lets them be written, by source type.
7. **Mute states:** that `$mute` above 0 on a strip not muted itself means a mute group or DCA.
8. **Remote lock:** that `tcplock` refuses writes but still allows reading.
9. **Meters:** order of the words and which point they measure. The document has DCAs 1 to 8 only; another program asks for all 16. The document was followed, so DCAs 9 to 16 have no meter. Newer firmware may have a second meter format, not used here. Gain reduction: the document gives 60 dB for the standard gate and 20 "for most", not which models differ. Those, and the sign, are assumed.
10. **Processor models:** whether parameters keep their addresses when the model changes. They are read again either way. A copy that changes a model waits a quarter of a second for the desk to rebuild the processor; a slower desk would refuse some of its settings, and they would be named.
11. **Effects:** which effects have parameters named by a number that is no frequency. The document has none.
12. **Spectrum:** the frequencies of the 120 bands. The document gives their number only; twelve to the octave from 20 Hz is assumed. And whether `rtasrc` moves what the meter `aa` measures, or only the desk's own screen.
13. **Meters of the effect units:** that the Combinator (`C5-CMB`) is what the document means by band gain reductions, and their sign. The limiter's two words, a tenth of a dB each, are in no document.
14. **Routing:** how many sources each group has on a Rack or Compact, that the numbers of buses, mains and matrices count left and right in turn, and that an output is silent with the group `OFF`.
15. **Sends** in mode `GRP`, where the level may have no effect.
16. **The fader scale** below −10 dB is a usual console law, not the desk's. The numbers in dB are exact, the position beside the desk's own fader may differ.
17. **Find** on a real network, firmware other than 3.0.5, and the Rack and Compact models.

First session, with the main outputs off or amplifiers down:

1. Connect. Do the names, levels and mutes match the desk? How long does "Reading the desk" take?
2. Move a fader on the desk and watch the panel. Then the other way, slowly, with one unused channel. Is any "did not take it" message shown?
3. Mute and unmute from both sides, by strip, mute group and DCA.
4. Pull the network cable, move three faders on the desk, plug it in. The desk must not move; the panel must show the new levels.
5. Move two faders in the panel at once, with someone moving a third on the desk.
6. Put a few unused channels in a VCA. Pull it down and back and compare the levels, on the desk too; mute and open it; link their faders and move one, link their sends and move one to a bus nobody hears; then recall a scene and see it start again at 0.
7. Give a mix to a phone and a tablet by its code, and move its sends there, also of strips whose sends are linked. Only that strip and that bus may change. Is the drag smooth over the Wi-Fi?
8. Compare meters with the desk's: input, output, silence, and what a gate and a compressor take away, on a WING with several models. Then those of an effect unit with a signal on its left side only. Then put a tone through a limiter, a Combinator, a De-Esser and each kind of compressor in an unused effect unit, and compare the gain reduction at about 3, 6 and 12 dB.
9. Open strips of each kind in Channel. Change the equaliser and dynamics on the desk.
10. Switch phantom power on an unused input with nothing connected. Then patch the channel to another preamp and look again.
11. Copy the equaliser and dynamics of one unused channel to another, on a WING also with another model, and compare them on the desk. Then undo.
12. In an effect unit nobody uses, load a reverb, a delay and a graphic equaliser from the panel, then another model on the desk. Compare every value with the desk's screen, and move one band from each side. Tap the delay's tempo to a song.
13. With amplifiers off, send an unused output another source in Routing, compare it with the desk's screen, and undo. On a WING, also try both sides of a bus. Leave the second set of inputs for a day without a show.
14. Send tones of 100 Hz, 1 kHz and 10 kHz through an unused channel, choose it in Spectrum, and compare frequency and level with the desk's own analyser. Then open the equaliser of another channel on the desk: does the panel name it?
15. Recall a harmless scene, then next and previous. Then load another show.
16. On a WING, lock remote control. The panels must say so.
17. Press **Find**.

## Tests

```bash
HUB_BIN=dist/studio-agent node --test ext/audio/test/*.test.mjs
```

`audio-lib` is the pure modules and the WING codec against the document's byte examples; `wing`, `x32`, `xair` and `sq` the backend on a real hub, one per make; `desks` and `several-desks-panels` a WING, an X32 and a mix of Playout at the same time; `vca` the VCAs; `audio-panels`, `desks-panels`, `effects-panels`, `spectrum-panels`, `routing-panel` and `vca-panels` the panels in Chromium. These use simulated desks on 127.0.0.1. `playout` and `playout-panels` use the real Playout backend, and `playout-engine` test tones through the real engine; it is skipped where the engine is not built. No test may ask for `{ "network": true }` or press **Find**: both broadcast.
