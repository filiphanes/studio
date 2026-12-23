# OGraf extension: design notes

An [EBU OGraf](https://ograf.ebu.io) server: graphics (Web Components with
`load/updateAction/playAction/stopAction/customAction/dispose`) on layered renderers. The operator's guide is
the last section of this file; the rest is for people changing the code.

## Code map

| File | What it holds |
| --- | --- |
| `backend.js` | Wiring: creates the server modules, registers the commands, runs the startup sequence |
| `server/library.js` | The graphics library (both roots, rescans, Server API DELETE state) and manifest helpers |
| `server/composition.js` | Renderers, sources, their KV keys, exclusive slots, renderer pages, the shared operations |
| `server/links.js` | Source-owned links: watch the linked keys, apply values and visibility |
| `server/presets.js` | Factory (`v_presets`) and user (`ograf/presets/<id>`) presets |
| `server/parameters.js` | Parameter writes from any client → operations; the startup replay |
| `server/api.js` | Bus requests `ograf/<op>` (reads, presets, transport, rescan) and the Server API routes |
| `state.js` | The one implementation of the key layout; assembles the ordered view (backend, panels, renderer pages) |
| `renderer.html` / `renderer.js` | The renderer page (an OBS/vMix browser source; two outputs per renderer: black and transparent) |
| `panels/` | Graphics, Sources, Compositor, Inspector, Preview |

The server modules share one object, `og`: each module adds its functions to it, and lists the names it uses
from the other modules at its top (destructured from modules created earlier, late-bound for `links.js`, which
`composition.js` calls back into).

## Renderers and the composition

- **Renderers are channels:** `channel/ograf/<r>` records. The manifest's `config.renderers` seeds `main` once;
  the Sources `⋯` menu writes and deletes channel keys live (add, rename, remove, copy URL), so a stage screen
  is a runtime change, not an edit and a restart. A channel that still has sources is put back when deleted.
- **One key per parameter.** Each source has a stable slug key `<s>` and its own parameters
  `ograf/<r>/<s>/graphic` (writing it under a new key creates the source), `/layer` (draw order), `/playing`,
  `/visible`, `/label`, `/transform`, `/data/<field>` and `/link/<field>`, plus the backend's read-only output
  `ograf/<r>/<s>/state` (instance id, step, command). Field names outside `[A-Za-z0-9_-]` are encoded as `=` +
  UTF-8 hex (`$visible` is `link/=24visible`).
- Data writes arriving in one burst become one `updateAction`.
- **Exclusive slots:** sources with the same layer number are exclusive. Playing or showing one hides and stops
  the others; stopping or hiding it leaves the slot empty (no fallback). The backend keeps this invariant;
  renderer pages only display the state. This is how lyrics, the Bible and media channels share one output
  without a special setup mode.
- The composition is persisted by the hub like every `ograf/` key (no state file of its own); the startup replay
  of the parameters is the composition. Keys of a renderer whose channel disappeared while the backend was down
  are deleted at startup.

## Source links

A source's inputs are its own keys: `ograf/<r>/<s>/link/<field>` = `"<kv key>[#<path>]"`. The backend watches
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
- Timed transport links: a source linked to a channel live record's `#file` (e.g. `media/<ch>/live#file`) follows
  that channel's visibility and pause, and is shown only when its graphic's kind matches the item. The check is
  the link key shape (`<ext>/<channel>/live`) or the record shape (`file` plus `startedAt`/`itemKind`/`paused`),
  so a live record from any extension works and the media extension's id is not special. A graphic declares the
  kind it plays with `mediaKind` (`image`/`video`/`audio`/`any`/`external`, default `any`) in its `.ograf.json`;
  the media extension has no graphic-id list. Players derive elapsed time from the channel's `startedAt` and
  the hub clock; there is no feedback message. Each renderer page aligns its media elements to that clock every
  animation frame: a one-shot seek when the playhead moves, a small `playbackRate` nudge for remaining drift
  (never a seek per frame, which would keep long clips buffering), so several output windows stay within about
  one source frame of each other.

## Server API and renderer pages

- The way into a file: a link to `#file` also brings the live record's `transition` (`{ style, duration }`, null for a cut), as the
  data field `fileTransition`. The media graphics (`files/ograf/graphics/_media.mjs`) then load the new file unseen, at most 3 s,
  while the old one stays, and the two change places (`_transition.mjs`, shared with the Playlist); the sound goes over with them.
  A take in the middle of one starts from the newest picture, and a page that opens shows what is on air at once.
- The standard Server API is served at `/ograf/v1` (an HTTP mount; panels use the bus requests instead).
  Numeric RenderTargets `{ "layer": n }` select the active source in a slot; keyed selectors address one variant.
- Stay compatible with the specification: the step model, `ReturnPayload`, problem documents.
- Renderer pages reconcile from KV `ograf/<r>/**` and execute graphic methods on request
  (`ograf/renderer/<r>/exec`), in order, after `load()` resolves.
- Each renderer is offered as two outputs: the black program page (`renderer.html?renderer={channel}`) and the
  transparent one (`…&bg=transparent`, the `key` output). `bg=transparent` adds the class `transparent` to
  `<html>` before the first paint (an inline head script — `renderer.js` is a deferred module), so the page keeps
  alpha to the canvas for browser sources that composite it (OBS, vMix, the engine's `pagesrc`). The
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
  `ograf/presets/<id>`. Applying one never overwrites linked fields: the links are reapplied after it.
- `clientInfo` carries `category` (`v_category` in the manifest, else the folder under `graphics/`, or
  `paper-shaders`); the Graphics panel's type/category header select filters Graphics, Presets and those categories
  without a second category source in the panel.
- The Inspector keeps Transform/Crop collapsed for a full-frame source (open when it has a non-default
  transform or the operator opened it) and keeps the internal instance id in the graphic row's tooltip.

## Operator guide

The `ograf` extension is an [EBU OGraf](https://ograf.ebu.io) graphics server. It comes with 101 graphics: 59 copied from SPX-GC, the nine official example packages from the [EBU OGraf repository](https://github.com/ebu/ograf/tree/main/v1/examples) under `ebu-ograf/` (minimal, logo, lower third, responsive lower third, headline, bar chart, scoreboard, weather, renderer test; MIT, copied unmodified), four transparent CSS-effect text graphics (neon text, metallic text, morphing text, stacked text), **Liquid glass** (lyrics on a refracting glass card over an image or video), **Media from URL** for direct image, video and audio addresses, **Playlist** (an M3U playlist of images and videos, see below), and 26 [Paper Shaders](https://github.com/paper-design/shaders) background and image-filter graphics under `paper-shaders/`. They are ordinary stored files in `files/ograf/graphics/` and `files/ograf/paper-shaders/`, served under `/files/ograf/`: lower thirds, lyrics and Bible cards, clocks, tickers, backgrounds and more. The bundled graphics library is grouped by category (`broadcast/`, `media/`, `time/`, `interaction/`, `background/`, `utility/`, `scripture/`), with the `church-bg/` collection, the `ebu-ograf/` examples and the `paper-shaders/` collection kept as their own folders. Manifests follow the EBU graphics schema; Studio's own vendor fields use the required `v_` prefix (`v_unlisted`, `v_category`), and bundled graphics that lack an image thumbnail get a generated 640×360 `thumbnails/<id>.webp`. The **Graphics** layout has the panels (Graphics, Sources, Inspector, Compositor, Preview). A retired alias carries `"v_unlisted": true` in its manifest, so the Graphics panel does not show it as a card, while an id already used in a saved composition still loads. The Paper Shaders come with their 90 official looks as factory presets; their shader parameters are data fields, while positioning, scaling and rotation stay in the OGraf source transform (the shader's internal sizing is fixed by the graphic). The runtime `DELETE /ograf/v1/graphics/{id}` hides a graphic completely (unlisted and unloadable) and stores that in the parameter `ograf/hidden`. A graphic card's context menu has **Rename…** (in place; the parameter `ograf/names` maps an id to the operator's name, shown in every list, the source picker, presets and the Server API's graphics list, while `GET /graphics/{id}` still returns the manifest as its file has it; an empty name brings the manifest's back) and **Delete** (hold; the same hiding as the Server API's DELETE). Neither touches the graphic's files, so a bundled graphic is not seeded again and a shared module stays; sources and cues name graphics by id, so a rename breaks nothing (`ograf/@graphicRename { graphicId, name }`, `ograf/@graphicDelete { graphicId }`).

- **Renderers and sources:**
  - A renderer is an output page: `/n/ograf/renderer.html?renderer=main`. Use it as an OBS or vMix browser source at 1920×1080; it is also in the Web panel's ★ Outputs menu and the Browser windows panel's output menu. The background is black.
  - Each renderer has sources: a **stable key** (the source name slugified, e.g. `lyrics`) and a **layer number** (draw order; higher on top). The key is what parameter keys and source links use, so external apps keep working when a source changes layer. The standard OGraf Server API still calls them RenderTargets `{ "layer": n }`; when several sources share a number, a numeric target selects the active source and keyed selectors address one variant.
  - The composition is **one KV key per thing an operator changes** (see **Parameters** below), which the hub saves in `data/state/` (every `ograf/*` key persists by default), so it survives restarts and a renderer page that opens later rebuilds it.
  - Renderers are **channels**, managed live: the Sources header's `⋯` menu adds (with a resolution), renames inline, removes (only when the channel has no sources) and copies the browser-source URL. Each channel is an instance, KV `channel/ograf/<id>` = `{ name, width, height, frameRate, renderType, description?, order? }`; any client adds, edits or removes one by writing or deleting that key (a channel that still has sources is put back, with a warning event). The manifest's `config.renderers` seeds `main` on first start. The Sources/Compositor/Preview selectors follow changes immediately — no restart — and **each panel keeps its own channel** (saved in the layout), so two Sources or two Previews can watch Program and Stage at once; only the *selected source* is shared across panels (Inspector/Compositor follow it). A stage screen is just another channel; its output page for OBS is `renderer.html?renderer=stage`, and lyrics reach it through its own target row (Inspector → ⇠ on the stage source's text field).
  - Each channel is **Realtime** (default) or **Non-realtime** (`⋯ → Rendering`). `renderType` is passed to every graphic's `load()`; a non-realtime channel does not autoplay, and the Inspector's **Time (ms) → Go** sends `goToTime()` to graphics that declare `supportsNonRealTime`. A source whose graphic does not support the channel's mode, or whose `renderRequirements` (resolution, frame rate, internet, engine) are not met, shows a **⚠** in its row with the reason.
  - A source row's background shows the static `actionDurations` progress of the last play/update/stop/custom action, so operators can see a 1 s lower-third animation or a 2.8 s custom action without watching the output.
- **Graphics:**
  - Every graphic appears as a card with a thumbnail: the manifest's `thumbnails` image, or else a live render with the graphic's default data, loaded only for cards near the viewport. A graphic that plays media declares `"mediaKind": "image" | "video" | "audio" | "any" | "external"` in its manifest; media-linked sources match the channel's item kind from that declaration (default `any`), so the media extension holds no graphic-id list.
  - **Presets** are their own cards with their own thumbnails (an explicit image, or a live render with the preset's data). A graphic can ship read-only presets in its manifest as `v_presets: [{ id?, name, data?, thumbnail?, description? }]`; operators save a source's params as user presets in KV `ograf/presets/<id>` (`{ name, graphic, data, thumbnail?, updated }`). Every card has a context menu (right-click, a long press on touch, or the menu key): a new source and Add to the Rundown, plus, on a user preset, rename, update from the selected source and change/remove its thumbnail (its trash button deletes it); a factory preset's menu copies it into user presets. Presets cover the schema-declared fields that are not driven by a source link; applying one restores the unlinked params and leaves lyrics/Bible/media links in charge.
  - Double-click loads a graphic or preset on a new source; **＋** adds another source. Cards can be dragged onto the Sources panel or the Compositor: drop one on a source/box to replace it, or on empty space for a new source. The Inspector's **★** menu applies a preset to the selected source or saves the current source as one (with an optional thumbnail upload).
  - **Upload** takes a graphic's `.ograf.json`, `.mjs` and asset files together and stores them in `files/ograf/graphics/`. Files copied into `graphics/` or `paper-shaders/` by hand are picked up too (both folders are watched), and ⟳ rescans on demand.
- **Steps on the hub clock:** a multi-step graphic (`stepCount` > 1, or -1 for an open count) steps with `playAction` `goto`/`delta`; the server keeps the step and stamps its origin, `stepAt` in `ograf/<r>/<s>/state`, which reaches the graphic as the vendor field `v_timing.atEpoch` (hub ms). The renderer gives every instance the hub clock (`el.clock()`), so a graphic that times itself from the step origin shows the same moment in every window and in a page opened late. A custom action with an integer `v_step` (`-1`, `1`) is a step, not an action: it runs as `playAction({ delta })`, so the server's step stays right. `ograf.nextStep` and `ograf.prevStep` step the panel's selection.
- **Playlist** (`media/playlist`): plays a **rundown file** (`/files/rundown/<id>.rundown.json`; type in the field to pick a rundown, `x-ui.suggest: "rundown/@suggest"`) or an Extended M3U file (`#EXTINF:<seconds>,<title>` before each path; paths relative to the playlist), images and videos one after another. From a rundown it plays the cues whose `media` is an image or video file, skipping the rest (the Rundown writes each cue's `media` into the file, from what the cue items declare: `"duration": "media"` on an address, such as a Media channel's file; nothing is guessed from the actions): a cue that continues **at its end** plays for its duration, a **follow** cue for its wait, and a cue that **waits for GO** holds until the next step; each comes in with its own transition, else the rundown's, else the graphic's, and the rundown's **Loop** wins over the field. In a group that plays by itself every cue goes on, a picture after the group's hold. Fields: the file, **Image length** for items without one (5 s), **Loop** (wrap, or hold the last item), **Transition** (cut, fade, dip to black, slide, zoom) and its length, **Fit** and **Volume**. Items are steps: Play starts at the first item (or `goto`), **‹** / **›** (the `prev`/`next` custom actions) and `nextStep`/`prevStep` move, and the position is computed from the step origin and the item lengths (videos without a length are probed), so outputs agree and a late page joins mid-item, mid-transition. A video on screen follows that timeline like a media channel does (`MediaFollower`: one seek on a jump, then small `playbackRate` nudges), so drift never restarts the decoder. Every take re-reads the file, so playlist edits apply on the next take.
- **OGraf Sources:** each row shows its layer number and has separate icon-only **Play** and **Stop** buttons plus clear; multi-step progress is shown in the subtitle as `1/5` (current/total). Double-click the number to change the layer, or the name to rename it. The Inspector's **Layer number** field sets the same value. Sources with the same layer number form an **exclusive slot**: playing one hides and stops the others, and stopping it leaves the slot empty (no automatic fallback). Drag a source onto another to put it in the same layer number. Rows are ordered by layer (top first), then by name, so going on air never reshuffles the list. The backend keeps this invariant. The header has Stop all, Clear all and the output page.
- **OGraf Inspector:**
  - The selected source's data, as a form built from the manifest schema. It understands OGraf GDD types, SPX field types and plain JSON-schema types, including a file picker that uploads to `files/ograf/media/`.
  - **Media from URL** shows a direct image, video or audio address without uploading anything. **Auto** takes the type from the address's extension; **Type** overrides it for extensionless URLs. Image, Video, Audio and Lower clip sources also accept a pasted URL in their media field, but the URL cue makes it explicit and auto-detects the element.
  - Data fields use compact label + control rows like the cue editor. The label is the short schema title, and its native tooltip holds the full schema explanation (title and description) plus whether the field is required, so long field explanations do not take permanent space.
  - Edits are applied live. The header has icon-only **Play** and **Stop** and one button per custom action (no action menu); an action with a `schema` opens a parameter form and sends the payload to `customAction()`. An action can declare an optional `v_icon` vendor field for its header icon; without one the button is label-only. A custom action (and `playAction`) may return updated state in `ReturnPayload.result`; schema-declared fields are adopted into the source's `data`, or an explicit `result.v_data` patch is used, so counter actions such as the scoreboard's Goal buttons update the Inspector and every station. Graphics that support non-realtime rendering get a **Time (ms) → Go** row (`goToTime()`) when the channel is non-realtime. Below the form are numeric transform fields.
  - **Every field is a parameter key**, e.g. `ograf/main/lyrics/data/line_one` (the ⌁ menu copies it). Anything that writes a value there updates the field, including `curl -d '"Hello"' http://studio.local:8000/set/ograf/main/lyrics/data/line_one`.
  - **⇠** links a field to a lyrics, Bible or media-channel value (text, song title, section, reference, translation, file, loop, volume, speed, start/end or position). A `$visible` link (`ograf/<r>/<s>/link/=24visible`, e.g. `"lyrics/live#visible"`, written to KV) plays the source when that presenter goes on air and stops it when it is blanked or cleared. The link is stored on the source; moving it to another layer or renaming it does not rewrite anything, and clearing/reloading the same source key reattaches it.
  - **Media channels** appear under **Media · <channel>** in the same menu. Link a media source's media field (`file` or `url`) to the channel's **file** value: that is the whole connection. Play/stop and the source-kind choice (image source for images, video source for videos) are automatic; link loop, volume, speed, start/end or position too if the source supports them.
  - **Exclusive layer numbers:** to let lyrics and the Bible share one output, give each presenter its own source and set both sources to the same **Layer number**. Their normal ⇠ field links and `$visible` links do the rest; the backend switches the slot, so only one source is on air at a time. Stopping the active source leaves the slot empty until another source is played.
- **OGraf Compositor:** a live preview of the renderer with OBS-style transform editing of the sources:
  - drag to move, snapping to the canvas edges, centre lines and other sources (hold Ctrl to override);
  - drag the 8 handles to resize; corners keep the aspect ratio unless you hold Shift;
  - Alt+drag a handle to crop;
  - drag the top handle to rotate (Shift: 15° steps);
  - arrow keys nudge (Shift: 10 px);
  - right-click, a long press or the menu key: fit, center, reset rotation or crop, bring forward or send backward (exchange the whole slot with the nearest one above/below, so they never merge);
  - the header toggles snapping and the safe-area guides (90% title-safe, 95% action-safe).
- **OGraf Preview:** the selected renderer at full resolution, scaled to the panel, with a checkerboard or black backdrop. Its sound starts **muted** (the output page is unaffected); the header's mute toggle unmutes only this preview, and the choice is saved per panel.
- **OGraf Server API** (the standard REST API for OGraf Controllers) is at `http://<hub>:8080/ograf/v1`. It supports:
  - graphics: `GET /graphics`, `GET` and `DELETE /graphics/{id}`, `GET /graphics/{id}/thumbnail?file=` (returns the image bytes with a 200, not a redirect);
  - renderers: `GET /renderers`, `GET /renderers/{id}`, `GET /renderers/{id}/target?renderTarget={"layer":1}` (or `?key=lyrics`; a numeric target selects the active source in that layer slot), and the renderer custom actions `stopAll` and `clearAll`;
  - graphic instances: `PUT …/target/graphicInstance/clear`, and `POST …/target/graphicInstance/load`, `updateAction`, `playAction` (with `currentStep` following the spec's step model), `stopAction` and `customActions/{id}`.

  Errors are RFC 7807 problem documents, and `550` means the graphic itself threw. Without a renderer page open, commands still update the state and answer straight away (with a status message saying so); the page catches up when it opens.
- **Parameters** (KV; `<r>` is the renderer id, `<s>` the source key). Any client changes the composition by writing these keys — a panel, a rundown cue, a control surface, a `set/<key>` request over the REST API — and the backend applies each write (a write is a take); the manifest's `properties` declares them, and an invalid value is corrected or rejected with an `event/ograf/error` naming the key.

  Every parameter, command and event: [docs/reference/ograf.md](../../docs/reference/ograf.md) (generated from the manifest). Behaviour the manifest does not describe:

  - `ograf/<r>/<s>/graphic`: writing the key again reloads a fresh instance.
  - `ograf/<r>/<s>/playing`: a take (`true` plays from the first step).
  - `ograf/<r>/<s>/visible`: show / hide without stopping.
  - `ograf/<r>/<s>/label`: a rename that changes the key is the panel API's `rename`.
  - `ograf/<r>/<s>/transform`: `{ x, y, w, h, rotation, opacity, crop: { l, t, r, b } }`; `null` fits the frame.
  - `ograf/<r>/<s>/data/<field>`: writes that arrive together become one `updateAction`.
  - `ograf/<r>/<s>/link/<field>`: the key that feeds the field is described in **Source links**; `$visible` is written `=24visible`.
  - `ograf/<r>/<s>/state`: the read-only record `{ graphicId, instanceId, name, step, action, loadedAt, activeAt }`.

  A field name with characters outside `[A-Za-z0-9_-]` is encoded in its key as `=` + the UTF-8 bytes in hex. A take from a rundown cue is a few writes, e.g. `ograf/main/welcome/graphic` = `"lower-third"`, `ograf/main/welcome/data/name` = `"Ann"`, `ograf/main/welcome/playing` = `true`; `ograf/main/welcome/playing` = `false` stops it.
- **Commands** (requests; the shell toasts a failure): `ograf.stopAll` and `ograf.clearAll` (an optional renderer id, or none for every renderer), `ograf.playSelected` (play/stop), `ograf.nextStep` and `ograf.prevStep` with the panel's selection `{ renderer, key }`. **Events:** `event/ograf/graphics` (the graphics list changed), `event/ograf/presets`, `event/ograf/error`.
- **Requests:** structural edits run as owner operations, queries on `ograf/<op>` (`load`, `rename`, `move` with swap, `clear`, `custom`, `presetSave`/`presetApply`/`presetDelete`, `graphics`, `graphic`, `presets`, `rescan`, `schema` for the Cue editor's dynamic fields, …; selectors take `key`, or `layer`/`renderTarget`) and write the same keys; plain value changes (data, transform, layer, playing, links) are parameter writes from the panels. Renderer pages answer `ograf/renderer/<id>/@exec` and build their view from the keys (`ext/ograf/state.js`).
