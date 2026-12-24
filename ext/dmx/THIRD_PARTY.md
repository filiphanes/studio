# Third-party code in `ext/dmx`

What the 3D view of the Stage panel (`panels/stage.js`) and of the stage pictures in the cue grid
(`lib/stage-pictures.js`) brings in: one library, and one port, which load only when one of them shows. Then the pictures of the show objects: symbols and gobos. zenoh-pico and yyjson, which the engine uses, are described in [README.md](README.md) ("Code map").

## three.js

| | |
| --- | --- |
| Upstream | <https://github.com/mrdoob/three.js>, npm package `three` |
| Version | 0.185.1, the newest that comes minified: from 0.186 on the package has no `*.min.js`, and the hub neither minifies nor compresses |
| License | **MIT**: [`vendor/three-0.185.1/LICENSE`](vendor/three-0.185.1/LICENSE) |
| Copied | `build/three.module.min.js` and the `three.core.min.js` it imports, unmodified (750,938 bytes, about 188 KB gzipped) |
| Used by | `viz/three.js`, the only file that names the version |

None of its addons are used: they import the bare name `three`, which would need an entry in the shell's import map.

## ASLS Studio (the 3D visualizer)

| | |
| --- | --- |
| Upstream | <https://github.com/ASLS-org/studio>, `src/plugins/visualizer/` |
| Revision | `886d4b334986ec0c212232eec761ea601984ef8e` |
| License | **GPL-3.0**: [`viz/LICENSE`](viz/LICENSE) |
| Copyright | Timé Kadel and contributors |
| Ported as | the files in `viz/`, except `arrange.js`, `orbit.js`, `scenery.js` and `three.js`, which are ours. Each ported file names its source, the date and what changed |

**What the licence asks.** `viz/` is a derivative of GPL-3.0 code. Running it, also on a show network, asks for
nothing. Giving somebody a build that contains it (a release archive, the Homebrew formula) means giving it under
GPL-3.0 terms: with the licence text, the notices and the source. Whether that reaches the rest of the program it is
shipped with is a question for whoever distributes it. To ship without it, leave out `viz/`, `panels/stage.js` and
`vendor/`, and the `dmx/stage` tab of `layouts/lighting.json`; nothing else uses them.

**Not taken:** Vue, axios, lodash, mitt and stats.js; three's OrbitControls, TransformControls and loaders; Draco;
the bundled moving-head model and floor photo (the bodies and the floor are generated); GDTF meshes; the grid helper.

## Tabler Icons (symbols)

| | |
| --- | --- |
| Upstream | <https://github.com/tabler/tabler-icons>, `icons/outline/` |
| Revision | `8274fc637765c4219ff3c33bbba3a316d6fd7a3c` |
| License | **MIT**, below |
| Copied | 97 drawings, as the `TABLER` list of [`lib/icons.js`](lib/icons.js): the paths unchanged, drawn 1.7 wide instead of 2 |

The other 34 symbols (`OWN`: lamps, light directions, drums and the like) are drawn for this extension.

```
MIT License

Copyright (c) 2020-2026 Paweł Kuna

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## QLC+ (gobos)

| | |
| --- | --- |
| Upstream | <https://github.com/mcallegari/qlcplus>, `resources/gobos/Others/` |
| Revision | `174fef0621ce31cf922a9c80035bad118fb4d1c4` |
| License | **Apache-2.0**: [`gobos/LICENSE`](gobos/LICENSE) |
| Copied | 67 patterns, as [`gobos/`](gobos). Each file names its source file |
| Changed | the open parts are white instead of transparent, so a gobo reads as light on a dark screen and projects on the Stage; named by what they show; editor metadata removed and coordinates shortened |
