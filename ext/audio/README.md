# Audio

Control of mixing desks, several at once: a mixer, a channel, an effects, a spectrum, a routing and a mute panel, graphic equalisers, tap tempo, own layers, monitor mixes for the musicians' own devices, copying and presets of channels and effects, and the desk's scenes, mutes and faders in rundown cues. The panels are the same for every make.

| Desk | Over | What it gives |
| --- | --- | --- |
| Behringer WING | TCP 2222 | everything below |
| Behringer X32, Midas M32 | UDP 10023 | everything below; **By group** is not told apart |
| Behringer X-Air (XR, X), Midas M-Air (MR) | UDP 10024 | the same, but level meters only for inputs, buses and main |
| Allen & Heath SQ-5, SQ-6, SQ-7 | TCP 51325 (MIDI) | mutes, levels, pan, assignments, scenes by number. Its protocol has no names, colors, meters, solo, preamps, processing, effects or routing, and it cannot be found by **Find** |
| Playout, a mix of this hub | the hub itself | each layer's sound as a strip: name, level, mute, meter, gate, dynamics, equaliser, and the main with its loudness processing. No buses, sends, pan, solo, effects, routing or scenes. See [Playout as a desk](#playout-as-a-desk) |

The drivers have been tested on a full-size WING with firmware 3.1.1 and on an X32 Rack with firmware 4.15. X-Air and SQ have been tested against simulated desks only. Read [Not verified on hardware](#not-verified-on-hardware) before the first show.

## Setting it up

1. Turn on **Audio** in the Extensions panel. It is off by default.
2. Open the **Audio** layout. While there is no desk, each panel asks for its make and address. **Find** looks for desks on every network of the hub's machine, and only when it is pressed.
3. On a WING, remote control must not be locked (Setup, Remote). A locked desk is shown, but not changed.
4. The mixes of Playout are in the same form, under **Mixes of this hub**.
5. For another desk, choose *Add a desk…* in the menu beside the desk's name, in any of the panels.

## What is worth knowing

**Several desks.** All of them stay connected, for example a WING for the room and a mix of Playout for the stream.

- Each panel shows one desk, and the layout keeps which one: two Mixer panels side by side are two desks at once.
- Layers, VCAs, links and scenes belong to one desk. Presets are for all.
- A desk that does not answer holds up no other.
- Renaming a desk, giving it another make or address, or removing it (with its layers and VCAs) sends nothing to it.
- One desk cannot be added twice, since two connections would work against each other.

**Faders.** A fader moves from where it stands: pressing it changes nothing, wherever the press lands. Shift is ten times finer. The faders of the Mixer can also be the sends to one bus, effect send or matrix; the panel then says so, and the fader on the right is that mix's own.

**Mutes** show the state, not the action: **On** passes sound, **Muted** is muted on the strip itself, **By group** by a mute group or a DCA (WING only), and **Layer off** is a layer of Playout that is switched off.

**Layers** are banks of your own, with strips of one desk in any order. A layer is the same on every screen, and each screen remembers which one it shows. A layer that belongs to a bus has that bus's sends as its faders, so it is one musician's monitor mix.

**VCAs and linked faders.** Every desk gets eight VCAs from here. A VCA is a DCA of this app: one fader and one mute for any strips, also buses or the desk's own DCAs.

- **It moves its members' faders**, which a DCA of the desk does not. It remembers each one's own level, so a VCA pulled to −∞ and back gives the same mix again, also when the hub was restarted in between.
- **Link faders:** a member moved here, by a fader or a cue, takes the others along by as many dB. A strip can be linked in one VCA only. Mutes are not linked; the VCA's mute is for all.
- A member moved on the desk itself moves nobody else. It has another level of its own from then on. A copy, a preset or an undo also changes only its own strip.
- **A mute opens only what it closed.** A strip that was muted before stays muted.
- **After a scene that moves its members, a VCA is at 0 and open again**, and nothing is sent. The same goes for members moved while the desk was not connected.
- **Link sends** does the same for the members' sends, to each bus, effect send or matrix by itself: with the drums linked, raising the kick in the singer's mix raises all the drums there and nowhere else. It moves levels only, not on or off, and a VCA's own fader does not touch sends.
  - A send that is off stays off, and comes up alone. After all were pulled to −∞ here, moving one of them up brings the balance back, until the hub restarts, a scene is recalled or the members change.
- **Links are for the engineer's panels.** The Monitor mix panel, and so a musician's device, follows none of them: a musician raises their kick alone, and their bus's own level moves no other bus. The engineer's next linked move keeps the balance the musician left.
- **Raised alone:** while a linked group is at −∞, a member raised by itself does not bring the others back. The VCA's fader does.
- If the desk refuses one member, the message names it and the VCA keeps showing its last level or state. Setting it again puts all of them right.

**A musician's own device.** Show the layer that belongs to their bus, then *Give to a musician…* in the layers menu. They scan the code, or open the copied link, on a phone or tablet in the same network. The page has that one mix: the send of each of its strips, on or off, and the bus's own level and mute. If the hub's machine is in several networks, choose the musician's under the code.

- What the engineer changes in the layer shows on the device at once. If the layer is deleted or no longer belongs to a bus, the page says so and has no faders.
- *Add to Home Screen* makes it open without the browser's address bar.
- It keeps people where they belong; **it is not a security barrier**. The hub has no passwords, so somebody who types its address opens the full interface. Keep the audience's Wi-Fi off the hub's network.
- The same mix can stand in any layout as the **Monitor mix** panel, which offers those of every desk.

**Channel.** The equaliser's curve is a drawing of the settings, not a measurement; a spectrum can be drawn behind it. **48 V** needs a second click, both ways.

**Effects.**

- **Another model** needs a second click, because the running effect and its settings are gone then.
- **Tap** sets a delay's time in the tempo of the song, from the second tap on. Up to nine taps are averaged, and two seconds without one start anew. Where a beat is longer than the delay can be, it is halved until it fits, and the button says so (`1/2`). A delay whose time has no unit, such as the WING's OilCan and BBD, has no Tap.
- **Gain reduction** is shown for some models only. On the X32 and X-Air: Precision Limiter, both Combinators, both De-Essers, and the Fair, Leisure and Ultimo Comps. On a WING: the limiter (`LIMITER`) and the Combinator (`C5-CMB`). An X32's or X-Air's Combinator sends it only while its own **Meter** is on *GR*; the panel says so otherwise.
- An X-Air has a graphic equaliser in every bus and the main mix too. It is in the Channel panel, and works when the equaliser's mode is **GEQ** or **TEQ**; the one that is not heard is drawn faint.
- The names of an effect's settings are the desk's own, in English.

**Spectrum.** What the desk's own analyser hears; an SQ does not give access to one. Choosing what it listens to changes no sound, but it does so for everybody: a desk has one analyser. A panel that shows it behind an equaliser asks the desk for that strip. When the analyser listens to something else, because of a colleague or the desk's own screen, the button names it and nothing is drawn: a spectrum is never shown behind another strip's curve. **History** begins when it is switched on; an empty stretch in it is time nobody was watching.

**Routing.** What each output of the desk gets, and on an X32 also the blocks behind its inputs, AES50 ports and card.

- **Nothing is sent as you choose.** Changed outputs are marked, **Send changes** sends them and **Undo** takes that back, each with a second click. Choices that were not sent are gone when the panel is closed or shows another desk.
- *Second set of inputs* is the desk's own switch for a virtual soundcheck: on an X32 the blocks for playback instead of those for recording, on a WING the alternative source of every channel. **It takes the stage away from the mix**, so it waits for **Send changes** too.
- On a WING an output that gets another group and number is off for the moment between the two, so it never passes a signal nobody chose. If the connection breaks just then, it stays off.
- What a channel gets is in the Channel panel, under *Source*.

**Copying and presets.** Filters, gate, dynamics and equaliser are copied unless you add more; 48 V, mute, solo, the input patch, inserts and what feeds an effect unit never are.

- Presets belong to the show, for every desk and every station.
- **Undo** puts back what the strips held before the last copy. It is gone when the panel is closed or shows another desk, and it does not know what was changed by hand in between.
- A preset from another make works as far as the desks agree. What this desk does not have, or not in that range, is left out and named, never bent to fit.

**Scenes** need a second click, because a scene moves everything at once. An SQ gives no list, so its scenes are recalled by number.

**In a rundown**, a cue can recall a scene, put a preset on a strip or an effect unit, set a mute group, a mute or a fader. Each has a field for the desk: a new cue is for the first one, and a scene or preset that names none is too. A new mute, mute group or fader cue has no strip or group chosen, and a fader no level: it is marked ⚠ and does nothing until you choose them. A set fader jumps to its level. With **Goes back** the cue fades it there and brings it back when it is over; a hand on the desk ends that for the fader it touches. A cue that runs while the desk is away fails, and is not caught up later.

When the desk is lost, the panels say so, keep the last known levels on show without meters, and take no input until it is back.

**Not here yet**, compared with an app such as Mixing Station: one tap for several delays, linking anything but levels, and a layer or a VCA with strips of two desks.

### Playout as a desk

The sound of a Playout channel is mixed in the GStreamer engine. Added as a desk, it has a strip for each layer, by the layer's number, and the main is the whole channel. Its mixes are offered only while Playout runs. Mixer, Channel, own layers, VCAs, linked faders, copying, presets, and mute and fader cues work on it as on any desk.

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
- **Playout is a driver, not a second mixer.** `drivers/playout.js` keeps nothing: it reads Playout's keys and asks for changes with the same `set/playout/…` requests as Playout's panels, so Playout stays the one writer. Ranges and choices come from Playout's schemas in the catalog. It is the only driver that uses the bus, and Audio does not need Playout to be there.
- **A desk may change its strips.** The driver then gives a new `desk` and emits `'desk'`; the panels keep the strips that stayed, so a fader under a finger is still held. `numbers` in `about` lists strips that are not simply 1 to *n*.

| File | |
| --- | --- |
| `lib/model.js` | strips, names, units, fader scale, meter and spectrum frames: what is the same for every desk, pure |
| `drivers/index.js` | the list of drivers, and what a driver must do |
| `drivers/table.js` | for desks with a fixed parameter list: reading, writing, asking again |
| `drivers/wing*.js`, `drivers/osc*.js`, `drivers/sq.js` | one protocol each; X32 and X-Air share `osc` |
| `drivers/playout.js` | a mix of Playout: which of its keys and fields are which parameters of a strip |
| `backend.js` | the desks there are, discovery, commands, presets |
| `desk.js` | one desk: mirror, sets, scenes, meters, spectrum, reconnecting |
| `drivers/osc-effects.js` | the 61 effect models of the X32 family, and what their numbered values are |
| `drivers/osc-reduction.js` | the gain reduction of twelve of them: which words, which scale |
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

**Another desk** is another driver: the interface is in the header of `drivers/index.js`. Add it to `DRIVERS` and its type and name to `channel/audio/*` in the manifest (`gddOptions.labels` is the make's name). Write it from the maker's document, with a simulated desk beside the tests.

## Protocols

### WING

From "WING Remote Protocols", V3.0.5-1, the native binary protocol. That document is the reference; this is what is used of it.

- **Find:** the text `WING?` to UDP 2222; a desk answers with its address, name, model, serial number and firmware, separated by commas.
- **Connection:** TCP 2222, up to 16 clients. It carries channels: `df d1` selects channel 2 (parameters), `df d3` channel 4 (meters). A data byte `df` that would read as such a mark is followed by `de`. The desk closes a connection that is silent for 10 seconds; this one asks for something every 2.5.
- **Parameters** form a tree. Each has a 32-bit address. `d7` and an address selects one, `dd` asks for the definitions of a node's children, `dc` for a value. `de` ends an answer. Reports of changes arrive without being asked for.
- **Values** are typed by their first byte: small integers and short texts in one byte plus data, 16- and 32-bit integers, floats. Definitions carry name, type, range, unit, choices and whether it is read-only.
- **Effects:** `/fx/1` to `/fx/16`. A change of `mdl` gives the node other parameters, which are asked for again. The bands of its graphic equalisers are named by their frequency (`1k25`).
- **Routing:** `/io/out/<group>/<n>/grp` and `in` name an output's source, `/io/altsw` switches every channel to its alternative source. The definitions allow 1 to 64 in every group, so how many there are is taken from the document's tables.
- **Meters:** the client names a UDP port and what it wants. The desk sends words of 1/256 dB until 5 seconds after the last renewal; this one renews every 2. It keeps one report for each connection, and a new request replaces it, whatever its id. So strips, effect units and spectrum are asked for together, and anew under another id when one comes or goes. All three are 1908 bytes, two packets on Ethernet.
- **Gain reduction** is not in 1/256 dB: 256 is 20 dB, for the standard gate and ducker 60. `DEQ`, `DEQ2` and `RIDE` send a gain, 15 dB for 256, of which only a cut is shown. The word of `WAVE` and `WARM` is no reduction. Many models stop at 256, so 20 dB is the most they show. In the effect units, a step is 6/2048 dB in the Combinator and 3/32 in the limiter.
- **Names and colors:** with `clink`, on by default, a channel or aux shows those of its source (`$name`, `$col`). A set then goes to the source, so every strip on that source shows it. Without a source that has a name, the set turns `clink` off.
- **Silenced:** `$mute` is above 0 for a strip's own mute and its mute groups. A DCA is not in it: it only takes the effective level `$fdr` to −144, so a strip with its fader up and `$fdr` down counts as silenced.
- **Analyser:** `/cfg/rta/rtasrc` takes 0 for none or the number of a strip, counted through channels, aux, buses, mains and matrices; `$src` says which one it is.
- **Scenes:** `/$ctl/lib/$actionidx` takes the number, `/$ctl/lib/$action` the verb: `GO` (the desk also has `GONEXT` and `GOPREV`, which the driver does not use).

### X32, M32, X-Air, M-Air

From [Patrick-Gilles Maillot's pages](https://sites.google.com/site/patrickmaillot/x32): "Unofficial X32/M32 OSC Remote Protocol", and the X-Air parameter list 1.14 amended by Dave Meadowcroft. The layout of the X-Air's meters was checked against [DigiMixer](https://github.com/jskeet/DemoCode). Neither is the maker's own document.

- **OSC over UDP.** The bare address asks, the address with a value sets. A float is a position from 0 to 1 on its parameter's scale; the scales are in `drivers/osc-layout.js`.
- **Reports:** `/xremote`, sent every 8 seconds, makes the desk report what others change. It does not report our own sets, so each is read back. An X32 answers a question before it has applied the set that came just ahead of it, usually about a millisecond later, so the question waits 2 ms and is repeated after 5 and 15 before the set counts as lost.
- **Lost datagrams:** every question is asked again when no answer comes. A lost report of a change on the desk's surface is not noticed until the parameter is read again.
- **Preamps:** gain and phantom power belong to the preamp a channel is patched to, so that is looked up first, and again when the patch changes.
- **Effects:** `/fx/1/type` is the model's number, `/fx/1/par/01` to `64` its values, whose meaning depends on the model. Ranges and steps are the X-Air list's, choices the X32 document's. Where they differ (Stereo Pitch, Dual Pitch, the M/S Fair Comp), a real X32 has what the X-Air list says. The X32's units 5 to 8 take only the models made for inserts and number them differently.
- **Routing:** `/outputs/…` on the X32 and `/routing/…` on the X-Air take the number of a source in one long list. The X32 also moves signals in blocks of eight or four, `/config/routing/…`, or one by one, `/config/userrout/…`; a change there can put another preamp behind a channel, so the preamps are looked up again.
- **Meters:** `/meters` with a table's number, renewed every 8 seconds. What an effect's dynamics take away is in ten words for each unit, in `/meters/14` (X32) and `/meters/3` (X-Air); `drivers/osc-reduction.js` has which and their scales.
- **Spectrum:** table 15 on the X32 and 4 on the X-Air, a hundred words of 1/256 dB, ten to the octave from 20 Hz. On the X32 `/-stat/rtasource` is what the analyser listens to: it counts the inputs and mixes from 0, and 98 more is after the equaliser. `/-prefs/rta/source` moves it only while the desk shows its own analyser page, so a set goes to both. On the X-Air the source is `/-stat/rta/source`.
- **Scenes:** `/-action/goscene` with 0 to 99 on the X32, `/-snap/load` with 1 to 64 on the X-Air. An X32 says `/-action/goscene` −1 whenever a scene has been loaded, by whomever. `/-show/prepos/current` has the number only while the desk's scene page shows scenes; with cues, a scene recalled on the desk is read, but no name is shown for it.

### SQ

From Allen & Heath's ["SQ MIDI Protocol", issue 5](https://www.allen-heath.com/content/uploads/2023/11/SQ-MIDI-Protocol-Issue5.pdf), for firmware 1.5. Its parameter tables are formulas in `drivers/sq.js`.

- **MIDI over TCP:** a parameter is an NRPN number, a scene a bank and program change.
- **Two settings of the desk change what the messages mean**, and neither can be asked for (Utility, General, MIDI). The MIDI channel is found by asking on all sixteen. The fader law is found from the levels: only the linear one uses the low bits. Until some level is up, no level is shown or set.
- **Groups** share twelve mixes with the buses, so group *n* has sends to buses 1 to 12 − *n* only.
- The document's example for −12 dB does not match its own table. The table is followed.

## Not verified on hardware

Only a WING and an X32 Rack have been connected so far (see below). The simulated desks (`test/fake-*.mjs`) follow the documents; where those are silent, both they and the drivers are assumptions.

**X32.** Checked on 2026-12-28 on one X32 Rack, firmware 4.15, with its own oscillator as the signal and sets on unused strips:

- reading 7,680 parameters in 0.4 s without a lost datagram, and with 5 % of them lost on purpose in about 5 s;
- the scales and lists of the mixer, routing and all effect models, compared with the text the desk itself gives for each value;
- sets: about 5 ms each, 100 at once, a fader another client moves, 60 sets with 20 % of the datagrams lost;
- mute groups, DCAs, a VCA of three faders, sends, names and colors, copy and undo, an output's source and back, the preamp behind another source;
- a lost connection: the desk does not move, and the new levels are shown;
- levels of channels, buses and effect units, what gate and compressor take away, the needles of the Limiter, Combinators, Leisure, Fair and Ultimo Comps, and which of a De-Esser's bands is which;
- the spectrum: its source, and its frequencies to within one band;
- scenes by name, number, next and previous, and recalled by another client: the desk has the new values after 0.2 to 0.4 s, and the hub a few milliseconds later. What the desk protects from scenes stays;
- phantom power from the panel and by another client, on a preamp that had it;
- Find over the network, from the button to the connected desk;
- 48 AES50 lines from a WING, 34 of them with a signal, each on its own number. Such a channel has no preamp in Studio.

Still open on the X32, M32, X-Air and M-Air:

1. **Scenes on an X-Air**, and on an X32 whose scene page shows snippets.
2. **Which parameters a model really has:** XR12, XR16 and X18 are treated as an XR18, X32 Core, Compact and Producer and the M32 as an X32.
3. **Preamps** behind user routing or a stage box.
4. **De-Esser reduction in dB:** its words follow the sound, but their scale was not measured.
5. **The number of clients:** the desks serve only a few at once. A tablet app beside the hub counts as one.
6. **Changes on the desk's surface** were made by a second connection, not by hand.
7. **The X-Air, all of it:** how fast questions may come; the order of its meter tables, above all that `/meters/6` has the channels' gates, their dynamics, the buses' and main's, in that order, and `/meters/3` the units one by one; the needles of its Fair and Ultimo Comps, read as the Mixing Station app does; that its spectrum has the X32's bands; and the order of its sources. Outputs a smaller model lacks simply do not answer and are not shown.
8. **The X-Air's bus graphic equaliser:** the list gives the bands as `20..20k`, and the spelling between is assumed (`31.5`, `1k25`). A band the desk does not know is shown faint and takes no input.

**SQ:**

1. **Many faders at once:** a VCA sets its members eight at a time and waits for each. How smooth a drag of a large one is over the SQ's MIDI is unknown.
2. **Finding the MIDI channel and the fader law.** A wrong law would set wrong levels: before anything else, compare 0 dB and −10 dB with the desk.
3. **Whether the desk reports changes** made on its surface for every parameter, and in both laws.
4. **What a scene recall answers.** The document names nothing, so the number shown is the one asked for.
5. **Firmware** later than 1.5, and how many MIDI connections the desk takes.

**WING.** Checked on 2026-12-28 on one full-size desk, firmware 3.1.1, with its own oscillator as the signal and most sets on unused strips:

- reading all 30,296 parameters (0.1 s, connecting included about 1 s), and names, colors, levels and mutes of every strip;
- sets: half a millisecond each, 100 at once, two faders here while a third moves on another connection, none refused by mistake;
- mute groups, DCAs, VCAs, sends, names and colors, copy with another model and undo, an output's source and back, all 65 models of an effect unit;
- a lost connection: the desk does not move, the new levels are shown, and a set made meanwhile never arrives;
- levels, the gain reduction of the dynamics models, the limiter and the Combinator, and the frequencies of the spectrum.

Still open:

1. **Scenes:** no show was open on that desk. That the number counts from 1, that the verbs act on the open show, and that the list is the choices of `$scenes`. Recall a harmless scene first.
2. **Remote lock:** that `tcplock` refuses writes but still allows reading.
3. **A desk busy for more than 2 seconds**, for example while loading a show, is taken for lost: panels lock and reconnect. No value is sent by that.
4. **Phantom power** was switched only on an AES50 input that had it, not on a local one. The desk says that gain and phantom can be written for every input, also for USB, where they do nothing.
5. **Gain reduction** of `ONEC`, whose make-up gain hid it, and of the effect units' other dynamics, which show none (`DE-S2` sends four words).
6. **Routing:** that the numbers of buses, mains and matrices count left and right in turn, and how many sources each group has on a Rack or Compact.
7. **Sends** in mode `GRP`, where the level may have no effect.
8. **The fader scale** below −10 dB is a usual console law, not the desk's. The numbers in dB are exact, the position beside the desk's own fader may differ.
9. Firmware before 3.1, where the meters may differ, the Rack and Compact models, and stage boxes.
10. **Changes on the desk's surface** were made by a second connection, not by hand.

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
HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/*.test.mjs
```

`audio-lib` is the pure modules and the WING codec against the document's byte examples; `wing`, `x32`, `xair` and `sq` the backend on a real hub, one per make; `desks` and `several-desks-panels` a WING, an X32 and a mix of Playout at the same time; `vca` the VCAs; `audio-panels`, `desks-panels`, `effects-panels`, `spectrum-panels`, `routing-panel` and `vca-panels` the panels in Chromium. These use simulated desks on 127.0.0.1. `playout` and `playout-panels` use the real Playout backend, and `playout-engine` test tones through the real engine; it is skipped where the engine is not built. No test may ask for `{ "network": true }` or press **Find**: both broadcast.
