# Recorder

Two things: the **journal**, an always-on record of the songs, verses and scriptures shown, and **takes**, started by
hand, of anything else. Neither knows what a song is; they record KV keys.

## The journal

It is on by default, starts with the backend, and needs nobody. The **Journal** switch in the panel's header
(`recorder/journal`) turns it off, and it then stays off, also after a restart, until it is switched on. It exists so
that operators' timing can later teach an automatic operator when to switch lyrics: a service that was not recorded
cannot be recorded again.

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

The generic KV capture layer. It watches the key expressions in `recorder/patterns` and keeps one take of
everything that changes under them. It deliberately knows nothing about lyrics, media, timelines or cues; a
consumer reads the take through `recorder/@events`, or saves it as JSON and processes it elsewhere.

## State and commands

| Key | Meaning |
| --- | --- |
| `recorder/patterns` | Writable array of key expressions (`lyrics/**`, `media/**`, `channel/**`…), each in one domain: not `**`, not a wildcard first chunk, not a bus key. Validated by the backend; an invalid set request is refused (`invalid`) and nothing is written. |
| `recorder/journal` | Writable boolean, on by default: the journal's switch. |
| `recorder/journalState` | Read-only `{ recording, file, count, lastAt, error }` of the journal; `count` is the entries in today's file. |
| `recorder/state` | Read-only live status `{ status, startedAt, endedAt, duration, count, epoch, error, playStartedAt, playEndedAt, playDuration }`. `persist: false`, so a hub restart starts idle. |
| `recorder/@command/start` | Start a new take; discards the previous events. Refused while playing. |
| `recorder/@command/stop` | Freeze the take. |
| `recorder/@command/play` | Replay the take from the beginning; writes each recorded put/delete at its offset. Refused while recording or with no events. |
| `recorder/@command/stopPlayback` | Stop playback after the already-queued writes finish. |
| `recorder/@command/save` | Write the full take to `files/recorder/recordings/<timestamp>-<epoch>-<n>.json`; returns `{ file, url, count }`. |
| `recorder/@command/clear` | Discard the take; refused (`busy`) while recording or playing. With `{ query }`, remove only events whose key/value text contains the query and advance `epoch` so open tables reload the remaining log. |
| `recorder/@events` | Service request `{ since?, limit? }` → `{ epoch, seq, first, reset, events, state }`. |

An event is `{ seq, at, key, value, op, revision, initial }`. `at` is milliseconds since the take started,
`op` is `put` or `del`, `initial` marks the starting value of a key, and a deletion carries `value: null`.
The timestamp is the hub clock at watch delivery; `seq` is per take and restarts on start/clear (the panel
uses `epoch` to notice).

## Playback and save

Playback sorts the take by `at`/`seq`, then a 25 ms timer writes each due event with `kv.put` or deletes it
with `kv.delete`; writes are queued on one chain so same-key events keep their order. Playback is a normal
client: target owners still validate and may correct a value. `recorder/state`'s `status` is `playing` until the
last event plus a short flush margin, or until `stopPlayback`.

`save` writes the same event list (plus patterns, timing and status) as a JSON file through the file store,
so a take survives a backend restart and can be handed to a later compiler. It uses `ctx.files.put` (the
same atomic `/files` path as panel uploads) and returns the public URL for the toast.

## Why the take is not in KV

The log can change at fader rate and is not state a late joiner needs. It stays in the backend and is read
through the service endpoint, incrementally by `seq`; the table never watches the log. `recorder/state` is the
small, low-rate status record. `config.maxEvents` (default 20000) bounds the take; overflow stops recording
and keeps what was captured.

Initial values are captured from the KV watch replay, so a take starts with the current state of every
matching key. Revisions are used to drop the duplicate deliveries overlapping patterns can produce. A pattern
edit while recording restarts the watchers; keys already recorded are skipped, new keys join at the current
offset. The recorder's own `recorder/` keys are never recorded (patterns, status or its state writes).

## Next step

The recorder captures, replays and exports. A separate compiler (timeline tracks, cue lists, lyric timing)
should consume a saved take or `recorder/@events`; keeping that mapping out of the recorder is what makes it
universal.
