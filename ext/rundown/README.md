# Rundown

The `rundown` extension is the show's spine: a cue list in the way of QLab and CasparCG, where **each cue is a flat list of
actions**. An action is one operation on one key, `{ op: "set"|"hold"|"put"|"delete"|"get", key, value }`:

- a state key **sets that parameter**: a request its owner applies and answers (`lyrics/song`, `media/program/file`,
  `ograf/main/lower/playing`); a document such as `layout/…` is written directly;
- with `hold` (**Goes back** in the Inspector) the value is there only while the cue runs, and then what was there comes back
  ([Values that go back](#values-that-go-back));
- `<ext>/@command/<id>` **runs a command**, with the value as its argument (`lyrics/@command/next`);
- a key with an `@` chunk **publishes** a message (`playout/main/@meter`).

So a rundown records and replays state, and any extension's new parameter can be put in a cue the moment it exists. The backend is
the engine: it owns the playhead and fires cues on GO, and when `rundown/cue` is written. Every parameter, command and event:
[docs/reference/rundown.md](../../docs/reference/rundown.md) (generated from the manifest). Below is what the reference does not
say.

## Cue lists

- **A list is a file and a set of keys.** `files/rundown/<id>.rundown.json` (`{ "format": "studio.rundown", "version": 1 }` and
  the list; `public/rundown-format.js`) holds the list as one document, its cues in order. In KV, `rundown/list/<list>` has the
  list's own fields and `rundown/list/<list>/cues/<cue>` each cue ([store.js](store.js)), so every station sees the same rundown,
  and two operators who edit different cues never write the same key.
- **KV is the show's copy.** The backend writes every change of it to the file. At start it loads only the files KV has no list
  for: a file that differs from KV's list (a standby's older copy, a file edited while the hub was off) is kept as
  `<id>.rundown.json.bak` and written again from KV, and a file older than its list's deletion (`rundown/deleted/<id>`) is only kept
  as the `.bak`. **To replace a list with a file, upload it while the Rundown runs.** Files written before keys lost their `kv/`
  prefix still load (`kv/lyrics/song` reads as `lyrics/song`, `command/lyrics/next` as `lyrics/@command/next`).
- **Order** is a number in each cue: the backend places a cue on a move request, writing the moved cue alone with a number between
  its new neighbours' (when none fits any more, it numbers them 1, 2, 3… again). Subcues are ordered among themselves, so a group
  moves with one write. A deleted group takes its subcues along, a deleted list its cues. A cue of a list that does not exist is
  refused (`not-found`). The panel renders from KV and edits through backend requests, never by changing its own copy of a list.
- **An edit sends only the fields it changes** (`merge`); of two operators who edit the same field of one cue, the last one wins.
- **In the file** every cue that shows a file carries `media` (its URL), computed on each write and never stored
  in KV.
- `rundown/active`, the list GO drives, is shared by every station. After a restart the playhead is restored; automatic continues that
  waited are not resumed.

## Firing a cue

**GO is one moment.** The actions of one extension run in order, each awaited (a parameter write, a command's reply, up to 4 s), so a
song is loaded before its verse is taken. Different extensions' actions run at once and start at one instant of the show clock.

- **A cue for several extensions is sent `leadMs` ahead** (the manifest's `config`, 30 ms by default; more for a slow link), each
  first request with `startAt`, so they take effect together. A cue for one extension starts as it arrives.
- **A slow or silent extension never delays the others.** When one extension must wait for another, use two cues, the first
  continuing automatically after 0 ms.
- **A GO never waits for the cue before it:** only an extension still busy with that one takes its next actions after it. An
  automatic continue does wait for its cue to finish.
- **A failed action does not stop the show** (an invalid address, a command nobody serves, its error): it is an `event/rundown/error`
  that every station shows, the next action runs, and the playhead still advances.
- **Disabled cues:** GO skips them; ▶ or a write of `rundown/cue` fires them too. The same id written again fires the cue again.
- **A cue can GO on:** the engine's own commands in a cue (`rundown/@command/go`) are sent without waiting.
- The command `go` replies once the cue's actions are done, or after 1 s while some still run, and fails with a reason (no rundown
  selected). Its keys are Space and `G`.

**Timing.** A cue waits for GO, continues automatically after a wait, or goes on at its end (its own duration, else its clip's
length). A chain keeps time: each wait counts from when the cue was due, not from when its actions finished. A manual GO, a cue fired
by hand or a reset cancels the pending chain. While a wait runs, `rundown/live` has `followAt`, the show time it fires, and
`followDuration` (both `0` when none).

**Transitions** (cut, fade, dip, slide, zoom; `transitionDuration` in seconds, 0.8 when none is set) say how a picture or a clip replaces the
one before it: on a cue the way into it, on a group into its cues, on the list the default. Where none of them says, GO cuts, and a
graphic that plays the rundown file uses its own. The owner of what the cue takes carries it out; what takes no transition (a song, a
level) is fired as it is.

## What is running

**Any number of cues run at once**, like in QLab. A cue runs (red) from GO until what it put on air is stopped, hidden or replaced,
whoever did it: a clip stopped in the Player ends its cue too.

- A clip that has ended on its last frame still runs, since it is still on the screen; a sound is over at its end. A looping clip runs
  until it is stopped. A cue that only sets a fader or sends a command is over at once.
- A pause, here or in the Player, also holds what waits for the end of the cue. The command `playPause` with a cue's id holds
  its clip or lets it go on, and **fires a cue that has nothing to hold**. `{ cue, paused }` says which of the two is meant: a pause
  that comes too late then puts nothing back on air.
- `rundown/running` ([running.js](running.js)) has the cues in the order they were fired: `since` is when each began (show ms), `of` how
  many things it puts on air, `on` those that still are (`{ "<address>": <content> }`), `clock` the transport of its clip, `pausedAt`
  since when that is paused. `rundown/live` is only the playhead: the last cue fired, which says what GO fires next.
- **NEXT** (the command `next`) takes what came on last one step on: the next verse, the next point of a graphic. A graphic on its last step is
  passed over, so NEXT never takes anything off air. When nothing has another step, or a group that plays by itself came on later, it goes to
  that group's next cue. A graphic that does not say how many steps it has (`stepCount: -1`) is known to be on its last one only after
  NEXT was pressed there once.
- The command `stop` takes a running cue (its id) off air, or every one without an id, also those of another rundown, and cancels an
  automatic continue that waits.

## Values that go back

An action with `op: "hold"` covers a value for as long as the cue runs: the music is down while the video plays, and then up again. It
works for whatever an extension lets be held ([docs/MESH.md](../../docs/MESH.md#held-values)): faders and mutes of a desk, the volume and layers of
Playout, blackouts, light levels, the current light cue.

- **`fadeIn` and `fadeOut`** of the cue (seconds) are for all its held values; without `fadeOut` they go back as they came.
- **How long:** a cue that holds runs until it is stopped, or until everything it put on air has ended, was stopped or was replaced. A
  cue that only holds runs until STOP. GO on the next cue does not end it, and BLANK does not either: what is hidden may be shown again.
- **Several at once** lie over each other, the later one on top. When the upper one is over, the value of the lower one is back.
- **A formula** in place of `value` (`{ "op": "hold", "key": "audio/foh/main/1/fader", "formula": "under - 12" }`) counts from the value beneath, so
  the cue takes the sound down by 12 dB, wherever it was.
- **By hand:** whoever moves a held fader has it at once, and it still goes back with the cue. A `set` in another cue stays for good.
- **Strength** (`playback/rundown/<list>.<cue>/level`, 0…1) is how strongly the cue holds. While it does, the Inspector has a fader for it above
  the cue's fields, which can be linked to another value like any other.

## Groups

A cue with `group` holds other cues, its subcues: each an ordinary cue whose `parent` is the group's id, one level deep
([groups.js](groups.js)). As in QLab, the group's mode says how its cues run:

- **Step with GO** (`step`): GO goes through them one by one, then on to the cue after the group; each continues automatically as it
  says itself.
- **Plays by itself** (`playlist`): a slideshow. GO starts it, and from then on it runs beside the show: GO goes on with the cues after
  the group.
  - A subcue stays for its own duration, a clip for its length, anything else for the group's **Hold each** (5 s). **Loop** goes round
    and round (on in a new group), else **After this cue: At end** goes on with the cue after the group.
  - When the next subcue goes on, what the one before still has on air goes off. A new group fades from one to the next (0.8 s); the
    fade starts when the next one is due and is part of its time.
  - It ends when it is stopped, and when another cue or a panel takes the place of what its subcue put on air, so a slideshow never
    takes the screen back.
  - After a restart it goes on by itself once the extension that shows its subcue answers, at once when that one's time is over. One
    that was paused stays paused, and one whose subcue is no longer on air is over.
  - Edits count from its next step on: a picture added, moved, taken out or disabled needs no new GO.
  - `rundown/groups` says where each is: the subcue it is at and when its next one goes (show ms; `0` while it is paused, with the ms
    `left`, or while its clip's length is not known). The commands `previous`, `next` and `playPause` take the id of the
    group or of the subcue it is at, or none for the group started last; pausing pauses its clip as well.
- **All at once** (`together`): GO fires them all, then goes on after the group.

▶ on a subcue fires it, whatever the mode. A group that plays by itself goes on from there, and the playhead stays where the show is
when the group was playing already.

A group's row keeps its buttons, dimmed while it does not run, and fills as its cues go: a group that plays by itself over the lengths
of all its cues that are on (not while one of them is unknown), any other with the running cue that has the longest to go.

**Pictures from the computer:** drop picture, video or sound files on a group (the middle of its row), between two cues, or use its
**+**. They are uploaded to the media store and become cues in the order of their names, on the channel the group's others go to. A
file already there (name and size) is used again; another one of that name gets a new name. What a browser cannot show (HEIC photos) is
named and left out. A clip put in a group that plays by itself gets its length as its duration.

## Planned times

A cue with a **planned time** (`plannedTime`, `HH:MM[:SS]`) goes by itself at that time of day, on the clock and time zone of the
machine that runs the Rundown ([planned.js](planned.js)).

- The playhead jumps to it, past the cues before it. A cue the playhead has already passed (taken early by hand) does not go again,
  except in a looping rundown.
- A time comes every day, unless **Rundown settings…** gives the rundown a **Date**: then it goes on that day only, and a time earlier
  than the planned one before it is after midnight.
- **A time that passes is not made up for:** on hold (`rundown/hold`, the countdown in the header or the command `hold`), while the
  engine is down, or when the machine slept through it. A cue more than 5 s late is skipped with a warning (`planned-missed`); take it
  by hand.
- `rundown/planned` is the active rundown's next planned cue and when it goes (show ms); `null` when none is ahead.

## The show check

The header's **✓** tries every enabled cue with the extensions that would play it, and nothing goes on air. It is safe at any time,
also during a show.

- **How:** `rundown/@check { list? }` → `{ list, checked, cues: [{ cue, address, code, … }], show: [{ extension, code, … }] }`
  ([check.js](check.js)). A cue's writes and commands go to their owners with the parameter `check` (docs/MESH.md "Rule 1"), so the
  extension that would apply a value says whether it can: a song that is gone, a verse that does not exist, a media channel or a graphic
  nobody has, an extension that is not running. Every `/files/…` a value names must be on the hub, and a `required` value filled in.
- **`show`** is what is wrong whatever the cues say: an extension that is not running on a machine that should run it, and what
  extensions check themselves (`rundown.check`, docs/extensions.md): Browser windows reports displays, sleep settings and full disks.
- **Not checked:** a message, a document and a read have no owner to ask; a disabled cue is left out; a cue that needs what an earlier
  cue sets up is judged without it, since the check sees the show as it is now.

## Editing cues

- **Every parameter is edited with the form its extension declares**, and an item that goes to a channel (media, graphics, playout) has a
  **Channel** choice that moves all its actions at once. A search for a song or a file changes nothing until a result is picked or a full
  path entered.
- **Goes back** on a value that can be held turns `set` into `hold` and back; the cue then has its two fades.
- **An item shows only what the cue sets;** what a cue does not set stays as it is on air. **+ Field** lists what else its extension lets
  a cue set there: a graphic's data fields (starting from their defaults), its layer, its position and size (starting from where the
  source is now, so set it up in the Compositor first), a clip's loop and volume, a song's blanking. Another graphic keeps the fields both
  have.
- **The Address editor covers everything else:** its autocomplete offers every declared parameter and command and the keys this rundown
  already writes; the value is the parameter's form when it has a schema, else plain text or JSON.
- **A cue without a title** is named after its content. **⚠** marks a cue with an incomplete action, or one the show check found a
  problem in, until it is edited or checked again.

How extensions offer cue items (`rundown.cue`) and lists to import (`rundown.import`) is in
[docs/extensions.md](../../docs/extensions.md) "Contributions". Lyrics offers its setlists: each becomes a rundown of song cues that
start at their first verse (`lyrics/song`, `lyrics/index` = 1).

## Requests

| Request | Does |
| --- | --- |
| `rundown/@add { item, value?, title?, actions?, channel?, list?, parent?, at?, before? }` | builds the cue a contributed item names (the payload panels drag) and appends it to the active rundown, or inserts it at `at` / before `before` in `list`, into the group `parent`. Replies `{ id, key, list, rundown, title }`. A panel's **Add to the Rundown** uses it when no Rundown panel is open |
| `rundown/@create { name, cues: [payload], loop?, transition?, transitionDuration? }` | makes a rundown of cue payloads, which may carry a cue's own fields too (`plannedTime`, `continue`, `duration`…). Its file is written before the reply `{ id, name, url, n }`; it does not become the active one. The Library makes its media playlists this way |
| `rundown/@cue-add { list?, cue, parent?, before? }` | adds a cue object (a note, a group…) to the active or named rundown; replies `{ id, key, list, title }` |
| `rundown/@cue-move { list?, cue, parent?, before? }` or `{ list?, cue, delta }` | places a cue (a group with its subcues) before a cue or one place up/down (`delta`: ±1, leaving a group at its end); replies `{ id, list, moved, n?, total? }` |
| `rundown/@cue-remove { list?, cue }` | removes a cue, and a group with its subcues |
| `rundown/@cue-duplicate { list?, cue, title? }` | duplicates a cue after itself (and a group's subcues), with `title` when given; replies `{ id, list }` |
| `rundown/@delete { id }` | removes a list, its cues and its file; the active rundown is refused (`busy`) |
| `rundown/@lists { media? }` | `{ items: [{ id, name, url, cues, loop }] }`, the rundowns with their files; `media: true`: only playlists, whose every enabled cue shows an image or video. `event/rundown/lists` says they changed |
| `rundown/@check { list? }` | the show check, above |
| `rundown/@continue { address, value }` | a presenter that runs out of content hands on to the show: the Rundown GOes only if the last cue fired, or one still running, wrote that value to that address (so a hand-taken passage never moves the show), and answers `{ advanced }`. NEXT after the last page of a Bible passage taken by a cue goes to the next cue this way |

**Undo.** The replies of the requests that edit a list carry `undo: { request, data, title }` (docs/extensions.md "Undo"), so a panel's
request is one undo step and a panel never writes a cue key itself. It names one of these, which refuse with `busy`, `exists` or
`not-found` when things are no longer as they were left: `rundown/@cue-remove` and `@delete` with how the cue or the list was made
(`expect`), `@cue-restore { list?, records }` and `@restore { id, list, cues }` for what was removed, and `@cue-place { list?, cue,
places, expect }` for a move, which puts back only where the cues were, not what somebody has edited in them since.

**Renames follow into the cues.** A stored file renamed anywhere (`event/<ns>/file` with `op: rename`) rewrites every cue value that is its
`/files/…` address, or one inside a renamed folder, with or without an origin and keeping a query. A library item renamed by its owner
(`event/<ext>/renamed { address, from, to, folder? }`, a song) rewrites the values of actions on that address. A cue or playlist named
after what was renamed takes the new name. A renamed rundown file is the same list under its new id.

**From outside:** run the command with a request (`curl http://studio.local:8000/rundown/@command/go`), or fire a cue
(`curl -d '"cue-id"' http://studio.local:8000/set/rundown/cue`).
