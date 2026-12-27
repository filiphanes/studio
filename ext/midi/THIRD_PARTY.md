# Third-party code in `ext/midi`

Node has no MIDI of its own. The ports are RtMidi's, through the binaries that `@julusian/midi` publishes ready built,
so a show machine compiles nothing.

| | [node-midi](https://github.com/Julusian/node-midi) | [RtMidi](https://github.com/thestk/rtmidi) |
| --- | --- | --- |
| What | npm package `@julusian/midi`: the binding for Node-API 7 | the MIDI library inside it |
| Version | 3.9.0 | the copy in that package |
| License | **MIT**: [`LICENSE`](vendor/julusian-midi-3.9.0/LICENSE) | **MIT** with a request: [`LICENSE-RtMidi`](vendor/julusian-midi-3.9.0/LICENSE-RtMidi) |

**Copied, unmodified:** `LICENSE` and `prebuilds/midi-<platform>/node-napi-v7.node`, here `midi-<platform>.node`, for macOS (arm64, x64), Linux with
glibc (arm64, x64) and Windows (x64), the platforms Studio Hub is released for. `LICENSE-RtMidi` is the notice of
`vendor/rtmidi/RtMidi.h`. The package's JavaScript and its other platforms are left out: `native.js` loads the binary
itself.

**Checked:** the package's SHA-512 is the one of the npm registry,
`nn5ry0YLfJ+u/cxuaGIpsM8XqnkLRIQp9ZNGC+NbOxuTYIZuJmkojLkKFZr+g040P9uAZDUwBevAxWswsyheFA==`, and its npm provenance names
the workflow `node.yaml` of the repository above at the tag `v3.9.0`.

**To update:** download the new package (`npm pack @julusian/midi@<version>`), compare both, copy the same files to
`vendor/julusian-midi-<version>/`, change the path in `native.js` and here, and run `node test/run.mjs ext/midi/test`.

**On Linux** the binary needs the system's `libasound.so.2` (package `libasound2`, `libasound2t64` or `alsa-lib`).
