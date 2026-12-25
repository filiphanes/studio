# OGraf example graphics

The official example packages from the EBU OGraf repository, copied unmodified:

- Source: <https://github.com/ebu/ograf/tree/main/v1/examples>
- Commit: `f89f78942cca0e035ba0c8896ed4d5defcbf0054` (2026-10-29)
- License: MIT © European Broadcasting Union, see [LICENSE](./LICENSE) or
  <https://github.com/ebu/ograf/blob/main/LICENSE>

Each subfolder is a self-contained graphic package (a `*.ograf.json` manifest, its
`graphic.mjs` and the assets it loads). The OGraf extension scans this folder like
any other graphic, so they appear in the Sources panel after a rescan.

`l3rd-name` is left out: it carries GSAP, whose licence gives Studio no right to pass it on. Git and
the release build ignore a copy of it here.

To refresh them, copy the folders from the upstream `v1/examples/` again rather
than editing these copies; the hub serves them as ordinary files.
