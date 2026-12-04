# OGraf extension: design notes

An [EBU OGraf](https://ograf.ebu.io) server: graphics (Web Components with
`load/updateAction/playAction/stopAction/customAction/dispose`) on layered renderers. The user-facing
reference is the OGraf section of the top-level `README.md`. This file is for people changing the code.

## Code map

| File | What it holds |
| --- | --- |
| `backend.js` | Wiring: creates the server modules, registers the commands, runs the startup sequence |
| `server/library.js` | The graphics library (both roots, rescans, Server API DELETE state) and manifest helpers |
| `server/composition.js` | Renderers, sources, their KV keys, exclusive slots, renderer pages, the shared operations |
| `server/links.js` | Source-owned links: watch the linked keys, apply values and visibility |
| `server/presets.js` | Factory (`v_presets`) and user (`ograf.presets.<id>`) presets |
| `server/parameters.js` | Parameter writes from any client → operations; the startup replay |
| `server/api.js` | NATS requests `ograf.<op>` (reads, presets, transport, rescan) and the Server API routes |
| `state.js` | The one implementation of the key layout; assembles the ordered view (backend, panels, renderer pages) |
| `renderer.html` / `renderer.js` | The renderer page (an OBS/vMix browser source; two outputs per renderer: black and transparent) |
| `panels/` | Graphics, Sources, Compositor, Inspector, Preview |

The server modules share one object, `og`: each module adds its functions to it, and lists the names it uses
from the other modules at its top (destructured from modules created earlier, late-bound for `links.js`, which
`composition.js` calls back into).

## Renderers and the composition

- **Renderers are channels:** `channel.ograf.<r>` records. The manifest's `config.renderers` seeds `main` once;
  the Sources `⋯` menu writes and deletes channel keys live (add, rename, remove, copy URL), so a stage screen
  is a runtime change, not an edit and a restart. A channel that still has sources is put back when deleted.
- **One key per parameter.** Each source has a stable slug key `<s>` and its own parameters
  `ograf.<r>.<s>.graphic` (writing it under a new key creates the source), `.layer` (draw order), `.playing`,
  `.visible`, `.label`, `.transform`, `.data.<field>` and `.link.<field>`, plus the backend's read-only output
  `ograf.<r>.<s>.state` (instance id, step, command). Field names outside `[A-Za-z0-9_-]` are encoded as `=` +
  UTF-8 hex (`$visible` is `link.=24visible`).
- Data writes arriving in one burst become one `updateAction`.
- **Exclusive slots:** sources with the same layer number are exclusive. Playing or showing one hides and stops
  the others; stopping or hiding it leaves the slot empty (no fallback). The backend keeps this invariant;
  renderer pages only display the state. This is how lyrics, the Bible and media channels share one output
  without a special setup mode.
- The composition is persisted by the hub like every `ograf.` key (no state file of its own); the startup replay
  of the parameters is the composition. Keys of a renderer whose channel disappeared while the backend was down
  are deleted at startup.

## Source links

A source's inputs are its own keys: `ograf.<r>.<s>.link.<field>` = `"<kv key>[#<path>]"`. The backend watches
each linked key once and applies it, so any parameter or output of any extension can feed a field. Moving a
source rewrites nothing; a rename moves its links with the key. The backend keeps an index from linked key to the
sources that read it (rebuilt when a link is written, never per delivery) and applies deliveries once per frame,
so a fader-driven link (60 writes/s or a burst) costs one pass and one update per source per tick, not one per KV
delivery.

- Owners put linkable values (including `visible`) into their live records (`createPresenter({ derive })`) and
  declare them on the read-only record schema with `x-ui.link` / `x-ui.visibility`; the Inspector builds its
  suggestions from those declarations, so a new presenter needs no OGraf change. OGraf does not derive values.
  A linked field shows its link as a `⇠ …` badge under the manual control, which turns read-only while the link
  owns the value, so a typed value is never silently overwritten.
- Text clears when the record goes off air, unless the source has a `$visible` link (then the graphic animates
  out with its last text).
- Timed transport links: a source linked to a channel live record's `#file` (e.g. `media.<ch>.live#file`) follows
  that channel's visibility and pause, and is shown only when its graphic's kind matches the item. The check is
  the link key shape (`<ext>.<channel>.live`) or the record shape (`file` plus `startedAt`/`itemKind`/`paused`),
  so a live record from any extension works and the media extension's id is not special. A graphic declares the
  kind it plays with `mediaKind` (`image`/`video`/`audio`/`any`/`external`, default `any`) in its `.ograf.json`;
  the media extension has no graphic-id list. Players derive elapsed time from the channel's `startedAt` and
  the hub clock; there is no feedback subject. Each renderer page aligns its media elements to that clock every
  animation frame: a one-shot seek when the playhead moves, a small `playbackRate` nudge for remaining drift
  (never a seek per frame, which would keep long clips buffering), so several output windows stay within about
  one source frame of each other.

## Server API and renderer pages

- The standard Server API is served at `/ograf/v1` (an HTTP mount; panels use the NATS requests instead).
  Numeric RenderTargets `{ "layer": n }` select the active source in a slot; keyed selectors address one variant.
- Stay compatible with the specification: the step model, `ReturnPayload`, problem documents.
- Renderer pages reconcile from KV `ograf.<r>.>` and execute graphic methods on request
  (`ograf.renderer.<r>.exec`), in order, after `load()` resolves.
- Each renderer is offered as two outputs: the black program page (`renderer.html?renderer={channel}`) and the
  transparent one (`…&bg=transparent`, the `key` output). `bg=transparent` adds the class `transparent` to
  `<html>` before the first paint (an inline head script — `renderer.js` is a deferred module), so the page keeps
  alpha to the canvas for browser sources that composite it (`wpesrc draw-background=false`, `cefsrc`). The
  default stays black and preview mode is unchanged.
- A custom action or `playAction` may return schema-shaped state in `ReturnPayload.result`; the backend adopts
  the schema-declared fields into the source's `data` (or an explicit `result.v_data` patch), so KV stays the
  source of truth for counters such as a scoreboard's score.

## Graphics and presets

- Two graphics roots, scanned and watched the same way (no "built-in vs uploaded" distinction):
  `files/ograf/graphics/` (most copied from SPX-GC; the official EBU examples under `ebu-ograf/` are third-party
  content, do not edit them casually) and `files/ograf/paper-shaders/` (26 graphics generated from Paper Shaders
  0.0.77, Apache-2.0: one shader per graphic, its visual params as data fields, its official looks as
  `v_presets`; OGraf's source transform is authoritative, so the shaders' `sizing` fields are not exposed).
- Presets: factory presets are the manifest's `v_presets` (read-only); operator presets live in
  `ograf.presets.<id>`. Applying one never overwrites linked fields: the links are reapplied after it.
- `clientInfo` carries `category` (`v_category` in the manifest, else the folder under `graphics/`, or
  `paper-shaders`); the Graphics panel's type/category header select filters Graphics, Presets and those categories
  without a second category source in the panel.
- The Inspector keeps Transform/Crop collapsed for a full-frame source (open when it has a non-default
  transform or the operator opened it) and keeps the internal instance id in the graphic row's tooltip.
