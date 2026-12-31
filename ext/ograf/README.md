# OGraf

The `ograf` extension is an [EBU OGraf](https://ograf.ebu.io) graphics server: graphics (Web Components with
`load/updateAction/playAction/stopAction/customAction/dispose`) on layered renderers. The first part is for whoever sets it up,
the second ([Inside](#inside)) for people who change the code. Every parameter, command and event:
[docs/reference/ograf.md](../../docs/reference/ograf.md) (generated from the manifest).

## Renderers

**A renderer is an output page:** `/n/ograf/renderer.html?renderer=main`. Use it as an OBS or vMix browser source at the channel's
size (1920×1080 for `main`); it is also in the Web panel's ★ menu and the Browser windows panel. Each renderer has two outputs: the
program on black, and a transparent one (`&bg=transparent`) that keeps alpha for software that composites it (OBS, vMix, a Playout
input).

- **Renderers are channels,** managed live in the Sources panel's `⋯` menu: `channel/ograf/<id>` =
  `{ name, width, height, frameRate, renderType, description?, order? }`. Any client adds, edits or removes one by writing or
  deleting that key. A channel that still has sources cannot be removed (`busy`). The manifest's `config.renderers` seeds `main` on
  first start. A stage screen is just another channel.
- **Each panel keeps its own channel,** so two Sources or two Previews can watch Program and Stage at once; only the *selected source*
  is shared across panels.
- **Realtime or non-realtime** (`⋯ → Rendering`): `renderType` is passed to every graphic's `load()`. A non-realtime channel does not
  autoplay, and the Inspector's **Time (s) → Go** sends `goToTime()` to graphics that declare `supportsNonRealTime`.
- **⚠ on a source:** its graphic does not support the channel's mode, or its `renderRequirements` (resolution, frame rate, internet,
  engine) are not met.

## Sources

Each renderer has sources: a **stable key** (the source name slugified, e.g. `lyrics`) and a **layer number** (draw order, higher on
top). Parameter keys and source links use the key, so external apps keep working when a source changes layer. Going on air never
reshuffles the list.

- **The same layer number is an exclusive slot:** playing or showing one source hides and stops the others, and stopping it leaves the
  slot empty (no automatic fallback). This is how lyrics, the Bible and media channels share one output: give each its own source and
  set the same layer number.
- **One key per thing an operator changes**, saved by the hub, so the composition survives restarts and a renderer page that opens later
  rebuilds it. `<r>` is the renderer, `<s>` the source key:

  | Key | What it does |
  | --- | --- |
  | `ograf/<r>/<s>/graphic` | the graphic. Written under a new key it creates the source, written again it loads a fresh instance; deleting it clears the source |
  | `…/playing` | a take: `true` plays from the first step, `false` stops |
  | `…/visible` | shows or hides without stopping |
  | `…/layer`, `…/label` | draw order; the name (a rename that changes the key is the request `rename`) |
  | `…/transform` | `{ x, y, w, h, rotation, opacity, crop: { l, t, r, b } }`; `null` fits the frame |
  | `…/data/<field>` | a data field. Writes that arrive together become one `updateAction` |
  | `…/link/<field>` | the key that feeds the field; `$visible` is written `=24visible` ([Source links](#source-links)) |
  | `…/state` | read-only: `{ graphicId, instanceId, name, step, stepAt, action, loadedAt, activeAt, more }`; `more` is whether there is another step. With an open count (`stepCount: -1`) that is known only once the graphic was asked to go past its last one |

  A field name with characters outside `[A-Za-z0-9_-]` is encoded in its key as `=` + the UTF-8 bytes in hex.
- **From outside:** `curl -d '"Hello"' http://studio.local:8000/set/ograf/main/lyrics/data/line_one`. A take from a rundown cue is a few
  writes: `ograf/main/welcome/graphic` = `"lower-third"`, `…/data/name` = `"Ann"`, `…/playing` = `true`. An invalid value is corrected
  or refused, with an `event/ograf/error` naming the key.
- **A custom action** (and `playAction`) may return updated state in `ReturnPayload.result`: schema-declared fields, or an explicit
  `result.v_data` patch, become the source's `data`, so a scoreboard's Goal button updates every station.
- **Compositor** modifiers: Ctrl ignores snapping, Shift frees a corner's aspect ratio (on a move it keeps one axis, on the rotation 15°
  steps), Alt+drag on a handle crops, arrow keys nudge (Shift: 10 px). Bring forward and send backward exchange whole layer slots, so
  they never merge.
- **Preview** starts muted and the output page is not affected; its own mute toggle is saved per panel.

## Source links

**⇠** in the Inspector links a field to a value of another extension (lyrics text, a verse reference, a media channel's file), and
**Other KV key…** to any key. The link is stored on the source, `ograf/<r>/<s>/link/<field>` = `"<kv key>[#<path>]"`; what can be
linked and how a link behaves is in [docs/extensions.md](../../docs/extensions.md) "Source links".

- **While a link owns a value the field is read-only,** so a typed value is never silently overwritten.
- **A `$visible` link** (`…/link/=24visible` = `"lyrics/live#visible"`) plays the source when that presenter goes on air and stops it when
  it is blanked or cleared.
- **Text clears when the record goes off air,** unless the source has a `$visible` link: then the graphic animates out with its last
  text.
- **Media channels:** link a media source's `file` or `url` to **Media · <channel> · File**, and that is the whole connection. The
  source follows the channel's play, pause and stop, and is shown only when its graphic's kind matches the item (Lower clip shows only videos, Title card only
  images, Media everything). Link loop, volume, speed, start, end or position too if the source supports them.

## Graphics

The library is every `*.ograf.json` under `files/ograf/graphics/` and `files/ograf/paper-shaders/`, watched for changes (⟳ in
the Library rescans on demand). The Library shows them under **OGraf**, a folder for each category, with the presets they ship with;
your own presets stand at the top ([library-ograf.js](library-ograf.js)).

**The graphics pack** is Studio's own 21 graphics, a download of its own: unpack `graphics-<version>.zip` into the folder `files/`, and
they appear in the Library. It adds to `files/ograf/` (in Finder choose **Merge**, not Replace). Without it there is no graphic to
show a media channel, a verse or a title with, only your own. Its source is [ograf/](../../ograf/) in the repository; in a checkout,
copy it in with `mkdir -p files && cp -R ograf files/`. In `graphics/`, by category:

- `broadcast/`, `media/`, `scripture/`: 14 copied from SPX-GC, four transparent CSS-effect texts (neon, metallic, morphing, stacked),
  **Liquid glass** (lyrics on a refracting glass card over an image or video), **Media** for an image, a video or audio, from a file or a
  direct address, and **Live video** for a channel or an input of Playout.

Any other OGraf graphic works too, such as the [examples of the EBU](https://github.com/ebu/ograf/tree/main/v1/examples): copy its folder
into `files/ograf/graphics/`.

**Your own graphics:** **Upload** takes a graphic's `.ograf.json`, `.mjs` and asset files together and stores them in
`files/ograf/graphics/<manifest name>/`; files copied into that folder by hand are picked up too. Manifests follow the EBU graphics
schema, and Studio reads a few fields of its own:

| Field | Meaning |
| --- | --- |
| `v_category` | the category, its folder in the Library; else the folder it is in |
| `v_presets` | `[{ id?, name, data?, thumbnail?, description? }]`: read-only presets the graphic ships with |
| `mediaKind` | `image`, `video`, `audio`, `any` (default) or `external`: what a media graphic plays |
| `v_step` on a custom action | an integer other than 0 makes the action a step (`-1` back, `1` forward) |
| `v_icon` on a custom action | its button's icon; without one the button shows its name |
| `x-ui` on a field | how its form shows it, as in a manifest ([docs/extensions.md](../../docs/extensions.md)): `pick` offers what an extension has |

A graphic of Studio's own extends the class in `ograf/graphics/_base.mjs` (the actions, the fade in and out, the fields, the moment
of a command) or one of the families on it: `_broadcast.mjs`, `_media.mjs`, `_surface.mjs`.

- **A card shows** the manifest's `thumbnails` image, or else a live render with the graphic's default data.
- **Rename and delete touch no files.** `ograf/names` maps an id to the operator's name, shown everywhere except `GET /graphics/{id}`,
  which returns the manifest as its file has it. **Delete** hides a graphic completely, in `ograf/hidden`. Sources and cues name
  graphics by id, so a rename breaks nothing.
- **Presets:** operators save a source's data as `ograf/presets/<id>` (`{ name, graphic, data, thumbnail?, updated }`): the Inspector's ★
  saves at once under the source's name, and the card's menu renames it and gives it a thumbnail. Fields that follow a link are left
  out when a preset is saved, and get their live values back when one is applied.
- **Media** also shows a direct address without uploading anything. **Auto** takes the type from the address's extension; **Type**
  overrides it for addresses without one. The Lower clip graphic accepts a pasted address too.

**Live video** shows a [Playout](../playout/README.md) channel (`main`) or input (`input/cam1`) in a renderer page, live from the
GStreamer engine over WebRTC. It needs Playout and the engine running; the **Source** field offers what there is.

- **It is connected only while it is on air,** so a camera is not kept open, nor encoded, for a source that waits. The picture
  therefore comes a moment after GO.
- **There is no hole in the picture:** another source comes on with its first picture, and when the connection is lost the last
  picture stays until it is back.
- **It has no transparency** (it is H.264): a channel without a background is black here.
- **In a renderer that is itself a Playout page input,** put the camera on a Playout layer under the graphics instead: the engine
  would encode and decode it once more, which adds delay. And a renderer that shows the channel it is on shows itself in itself.
- **A browser without H.264** says so in place of the picture.

## Server API

The standard REST API for OGraf Controllers is at `http://<hub>:8080/ograf/v1`:

- graphics: `GET /graphics`, `GET` and `DELETE /graphics/{id}` (hides it; `?force=true` deletes its files), and
  `GET /graphics/{id}/thumbnail?file=` (the image itself, not a redirect);
- renderers: `GET /renderers`, `GET /renderers/{id}`, `GET /renderers/{id}/target?renderTarget={"layer":1}` (or `?key=lyrics`), and the
  renderer custom actions `stopAll` and `clearAll`;
- graphic instances: `PUT …/target/graphicInstance/clear`, and `POST …/target/graphicInstance/load`, `updateAction`, `playAction` (with
  `currentStep` following the spec's step model), `stopAction` and `customActions/{id}`.

A numeric RenderTarget (`{ "layer": n }`) selects the active source of a slot, a keyed one a single source. Errors are RFC 7807 problem
documents, and `550` means the graphic itself threw. Without a renderer page open, commands still update the state and answer straight
away, with a message saying so; the page catches up when it opens.

## Inside

| File | What it holds |
| --- | --- |
| `backend.js` | Wiring: creates the server modules, registers the commands, runs the startup sequence |
| `server/library.js` | The graphics library (both folders, rescans, hidden graphics) and manifest helpers |
| `server/composition.js` | Renderers, sources, their KV keys, exclusive slots, renderer pages, the shared operations |
| `server/links.js` | Source links: watch the linked keys, apply values and visibility |
| `server/presets.js` | Factory (`v_presets`) and user (`ograf/presets/<id>`) presets |
| `server/parameters.js` | Parameter writes from any client → operations; the startup replay |
| `server/api.js` | Bus requests `ograf/@<op>` and the Server API's routes |
| `keys.js`, `state.js` | The key layout, and the ordered view of it for the backend, the panels and the renderer pages |
| `renderer.html`, `renderer.js` | The renderer page |
| `panels/`, `inspect-source.js` | Sources, Compositor and Preview; the source's editor in the Inspector |

The server modules share one object, `og`: each adds its functions to it, and lists the names it uses from the other modules at its top
(destructured from modules created earlier, late-bound for `links.js`, which `composition.js` calls back into).

- **Parameters are the state.** The backend applies each write (a write is a take), and the startup replay of the parameters is the
  composition. Structural edits are requests on `ograf/@<op>` (`load`, `rename`, `move` with `swap`, `clear`, `custom`, `presetSave`,
  `presetApply`, `presetDelete`, `graphicRename`, `graphicDelete`, `rescan`; `graphics`, `graphic`, `presets` and `schema` read) that write
  the same keys. Keys of a renderer whose channel disappeared while the backend was down are deleted at startup.
- **Renderer pages** build their view from `ograf/<r>/**` and execute graphic methods on request (`ograf/renderer/<r>/@exec`), in order,
  after `load()` resolves. `bg=transparent` adds its class to `<html>` in an inline head script, before the first paint, because
  `renderer.js` is a deferred module.
- **Stay compatible with the specification:** the step model, `ReturnPayload`, problem documents.
- **Steps run on the hub clock.** A multi-step graphic (`stepCount` > 1, or -1 for an open count) steps with `playAction` `goto`/`delta`;
  the server keeps the step and stamps its origin, `stepAt`, which reaches the graphic as `v_timing.atEpoch` (hub ms). Every instance has
  the hub clock (`el.clock()`), so a graphic that times itself from the step origin shows the same moment in every window and in a page
  opened late.
- **Links:** the backend keeps an index from linked key to the sources that read it, rebuilt when a link is written, and applies
  deliveries once per frame, so a fader-driven link (60 writes/s) costs one pass and one update per source. OGraf does not derive values:
  owners put linkable values, `visible` included, into their live records and mark them `x-ui.link`, so a new
  presenter needs no change here.
- **Links to a channel's `#file`** are known by the shape of the key (`<ext>/<channel>/live`) or of the record (`file` plus
  `startedAt`/`itemKind`/`paused`), so a live record from any extension works and nothing knows the media extension's id or a list of
  graphics.
- **Media keep time without feedback.** Players derive the elapsed time from the channel's `startedAt` and the hub clock, and the page
  starts the clips (`MediaFollower`): a clip waits on its first frame, and `play()` comes ahead of `startedAt` by what this browser needs
  to start one, which it learns from its own starts and remembers. A page that joins a running clip cues it 0.6 s ahead of the clock and
  starts when that catches up. What was on screen before a cut stays until the new clip runs. A clip that plays is left alone, never sped
  up or slowed down, since that makes the sound drop out (in Safari above all); only one that is more than 5 s off is aimed again.
- **A graphic with a clip of its own** lets the page start it with `mediaEl()` (the element that plays) and `follows(el)`, which the page
  replaces: when it returns true, the graphic does not call `play()`.
- **Only the picture or the sound of a video:** a link to `#file` also brings the live record's `stream`, as the data field `fileStream`
  (`video`, `audio`, null for both). The media graphics mute the element or hide it; it plays on, so a change is seamless.
- **The way into a file:** a link to `#file` also brings the live record's `transition` (`{ style, duration }`, null for a cut), as the data
  field `fileTransition`. The media graphics (`ograf/graphics/_media.mjs`) then load the new file unseen, at most 3 s, while the old
  one stays, and the two change places (`_transition.mjs`); the sound goes over with them. A take in the middle
  of one starts from the newest picture, and a page that opens shows what is on air at once.
