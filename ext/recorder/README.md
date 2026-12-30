# Recorder

The **journal** is an always-on record of the songs, verses and scriptures shown. It does not know what a song is; it records KV keys.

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
  Leave it out when learning timing.
- Every change is written through the hub's file storage at once. If the write fails, operators see one error, and the
  changes wait in memory and are written when it works again. A power loss can cut off the last line; readers skip a
  line that does not parse (`parseJournal` in `journal.js`).
- Files are never deleted by the recorder. They are in the show's file library (`files.library`), so every agent keeps a
  copy and the next recorder leader goes on in the same file.
- No audio is recorded here (the Tracks panel of the Playout extension does that), and nothing says which operator made a change.
