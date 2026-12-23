# Third-party code in `ext/dmx`

What the Stage panel (`panels/stage.js`) brings in: one library, and one port. Both load only when a Stage panel
opens. zenoh-pico and yyjson, which the engine uses, are described in [README.md](README.md) ("Code map").

## three.js

| | |
| --- | --- |
| Upstream | <https://github.com/mrdoob/three.js>, npm package `three` |
| Version | 0.170.0, the one ASLS Studio is written for |
| License | **MIT**: [`vendor/three-0.170.0/LICENSE`](vendor/three-0.170.0/LICENSE) |
| Copied | `build/three.module.min.js`, unmodified (691,648 bytes, about 172 KB gzipped) |
| Used by | `viz/three.js`, the only file that names the version |

None of its addons are used: they import the bare name `three`, which would need an entry in the shell's import map.

## ASLS Studio (the 3D visualizer)

| | |
| --- | --- |
| Upstream | <https://github.com/ASLS-org/studio>, `src/plugins/visualizer/` |
| Revision | `886d4b334986ec0c212232eec761ea601984ef8e` |
| License | **GPL-3.0**: [`viz/LICENSE`](viz/LICENSE) |
| Copyright | Timé Kadel and contributors |
| Ported as | the files in `viz/`, except `orbit.js` and `three.js`, which are ours. Each ported file names its source, the date and what changed |

**What the licence asks.** `viz/` is a derivative of GPL-3.0 code. Running it, also on a show network, asks for
nothing. Giving somebody a build that contains it (a release archive, the Homebrew formula) means giving it under
GPL-3.0 terms: with the licence text, the notices and the source. Whether that reaches the rest of the program it is
shipped with is a question for whoever distributes it. To ship without it, leave out `viz/`, `panels/stage.js` and
`vendor/`, and the `dmx/stage` tab of `layouts/lighting.json`; nothing else uses them.

**Not taken:** Vue, axios, lodash, mitt and stats.js; three's OrbitControls, TransformControls and loaders; Draco;
the bundled moving-head model and floor photo (the bodies and the floor are generated); GDTF meshes; the grid helper.
