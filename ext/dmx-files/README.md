# DMX show files

The file side of [DMX Lighting](../dmx/README.md): saving and loading show files, and GDTF import. It is a Node
backend of its own, so the C engine (dmx-host) reads no show files and stays small enough for a microcontroller.

- **No keys of its own.** It writes the show through the engine's `set/dmx/<key>` requests (`ctx.kv`), like any
  client, so the engine checks every record. It needs DMX Lighting enabled and running.
- **One way in for DMX panels:** the manifest contributes `dmx.showFiles` (`{ list, save, load, import }`, the request and
  command keys below); the Playback menu and GDTF import use that contribution and disable their controls when this
  extension is off or not running, with no local fallback.
- **The links go with the show.** What drives a field of an effect (the ⇠ menu) is a rule of Logic, which deletes it with the effect. A
  save writes those links into the file (`links`), and a load puts them back in place of the ones that are there. Rules that
  somebody wrote are no part of a show. A file from before it had `links`, and the demo, leave the links as they are: save such a
  show once more to keep its links.
- **Files stay DMX Lighting's:** `files/dmx/shows/`, `files/dmx/gdtf/` and `files/dmx/media/`, the folders its
  manifest manages. Files are read through the agent's gateway, which answers from any agent that has them, and
  written to this agent.
- **What a show holds** comes from DMX Lighting's manifest in the catalog (`catalog/dmx`): every property that is
  writable and persisted. Outputs (`status`, `live`, `timecode/live`) and the programmer are not saved.
- Off until an operator enables it, like DMX Lighting.

## Commands and requests

| | Argument | Reply / action |
| --- | --- | --- |
| `dmx-files.save` | `{ name }` | write the show to `files/dmx/shows/<name>.show.json` on this agent |
| `dmx-files.load` | `{ name }` | replace the show with that file; `demo` loads DMX Lighting's `demo.show.json` |
| `dmx-files/@shows` | none | `{ shows: [{ name, file, size, modified, agent?, bundled? }] }`, the newest copy of each name on any agent; the demo has `bundled: true` |
| `dmx-files/@import` | `{ file }` (`<name>.gdtf`, `gdtf/<name>.gdtf` or `/files/dmx/gdtf/<name>.gdtf`) | `{ fixtureTypes: [id], warnings }`; writes the new family, channel-type and fixture-type records, and the artwork (thumbnail, gobo images) to `files/dmx/media/` |

A name is 1–64 characters of `A-Z a-z 0-9 space _ . -`, not starting with `.`. Errors: `invalid` (a bad name, not a
show file, records the engine refused: the count and the first three), `not-found` (no agent has the file),
`failed` (DMX Lighting is not in the catalog).

A show file is `{ "format": 1, "records": { "<key without dmx/>": value } }`. A load deletes the saved keys the file
does not hold (dependents first), then writes the file's records in dependency order (families, channel types,
fixture types, fixtures, groups, presets, effects, cuelists, cues, interfaces, then a
cuelist's `current`), skipping values already stored. A cue that the file makes current is taken with its fade, as a
`go` would; dmx-host's own restart restores it without one.

## Code

- `backend.js`: the commands and the two requests.
- `shows.js`: which keys a show holds and the order a load writes in (no I/O).
- `gdtf.js`, `xml.js`, `zip.js`: the GDTF importer, ported from dmx-host's C importer
  (`importGdtf(bytes, existing)` → the records it creates, the artwork, the warnings), with its streaming XML
  reader and a ZIP reader over `node:zlib`.

Tests: `node test/run.mjs ext/dmx-files/test/` (`files.test.mjs` runs both extensions on `dist/studio-agent`; build
dmx-host first with `make -C ext/dmx/engine`).
