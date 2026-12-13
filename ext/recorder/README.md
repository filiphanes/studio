# Recorder

The generic KV capture layer. It watches the key expressions in `recorder/patterns` and keeps one take of
everything that changes under them. It deliberately knows nothing about lyrics, media, timelines or cues; a
consumer reads the take through `recorder/@events`, or saves it as JSON and processes it elsewhere.

## State and commands

| Key | Meaning |
| --- | --- |
| `recorder/patterns` | Writable array of key expressions (`lyrics/**`, `media/**`, `channel/**`…), each in one domain: not `**`, not a wildcard first chunk, not a bus key. Validated by the backend; an invalid set request is refused (`invalid`) and nothing is written. |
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
