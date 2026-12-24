# Recorder

Two things: the **journal**, an always-on record of the songs, verses and scriptures shown, and **takes**, started by
hand, of anything else. Neither knows what a song is; they record KV keys.

## The journal

It exists so that operators' timing can later teach an automatic operator when to switch lyrics: a service that was not
recorded cannot be recorded again. So it is on by default and needs nobody. The **Journal** switch
(`recorder/journal`) turns it off, and it then stays off, also after a restart, until it is switched on.

It appends to `files/recorder/journal/<day>.jsonl` (the local day), one JSON object per line:

```json
{"time":1797939339946,"key":"lyrics/live","value":{"path":"…","title":"…","index":2,"text":"…","visible":true},"revision":"…"}
```

| Key (`config.journal`) | What it adds |
| --- | --- |
| `lyrics/current` | the loaded song with the text of every verse, as it was that day |
| `lyrics/live` | the verse on screen, blank and clear included |
| `bible/live` | the scripture on screen, with its text and translations |
| `rundown/live` | the cue on air: a verse taken together with it came from a cue, not from a hand |

- `time` is show time in ms, stamped when the owner wrote the value. A recording by track of the Playout extension notes
  its start in show time (`startedAt` in its `recording.json`), so it lines up with the journal.
- `initial: true` marks the state found when recording began (or carried into a new day's file), not a take.
  `playback: true` marks what happened while a take was being replayed. Leave both out when learning timing.
- Every change is synced to the disk at once. If the disk fails, operators see one error, and the changes wait in memory
  and are written when it works again. A power loss can cut off the last line; readers skip a line that does not parse
  (`parseJournal` in `journal.js`).
- Files are never deleted by the recorder. In a show with several hubs they are on the machine whose recorder leads.
- No audio is recorded here (the Tracks panel of the Playout extension does that), and nothing says which operator made a change.

## Takes

A take is everything that changes under the key expressions in `recorder/patterns`, each in one domain: not `**`, not a
wildcard first chunk, not a bus key. The first start sets `lyrics/**`, `media/**`, `ograf/**` and `rundown/**`. An
invalid list is stored but not used: the recorder logs a warning and keeps the last valid one until it restarts, which
puts these defaults back. The recorder knows nothing about lyrics, media,
timelines or cues: a consumer reads the take through `recorder/@events`, or processes a saved one elsewhere. The keys
and commands are in [docs/reference/recorder.md](../../docs/reference/recorder.md). What it does not say:

- **Starting** a take discards the previous one. A hub restart starts idle.
- **Refused:** `start` while playing, `play` while recording or without events, `clear` while recording or playing
  (`busy`). `clear` with `{ query }` removes only the events whose key or value contains it, and advances `epoch`, so open
  tables reload.
- **Saving** writes `files/recorder/recordings/<timestamp>-<epoch>-<n>.json`: the events, patterns, timing and status. So
  a take survives a restart of the backend.
- **Reading:** `recorder/@events { since?, limit? }` → `{ epoch, seq, first, reset, events, state }`.

An event is `{ seq, at, key, value, op, revision, initial }`. `at` is milliseconds since the take started, on the hub
clock at the watch's delivery; `op` is `put` or `del`, `initial` marks the starting value of a key, and a deletion
carries `value: null`. `seq` is per take and restarts with a start and with a `clear` that leaves nothing (`epoch` tells
a reader).

A take starts with the current state of every matching key. A pattern edit while recording restarts the watchers: keys
already recorded are skipped, new keys join at the current offset. The recorder's own keys are never recorded.

**Playback** goes through the take in its order: a 25 ms timer writes each due event with `kv.put` or deletes it with
`kv.delete`, one after another, so events of one key keep their order. It is a normal client: owners still validate
and may correct a value.

**Why the take is not in KV:** the log can change at fader rate and is not state a late joiner needs. It stays in the
backend and is read incrementally by `seq`. `config.maxEvents` (20000) bounds it; overflow stops recording and keeps what
was captured.
