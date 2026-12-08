Vendored third-party libraries — sACN (E1.31) output transport
==============================================================

The C server links the ETCLabs sACN stack (Apache 2.0) for its sACN /
ANSI E1.31 transmitter (c/sacn.{h,c} is a thin adapter; the wire bytes,
sequencing, keep-alives and universe lifecycle live in these snapshots).
Both are vendored as source snapshots (the mongoose pattern: clone +
`make -C c server`, no submodules, no network at build time).

sacn/   — ETCLabs/sACN            https://github.com/ETCLabs/sACN
etcpal/ — ETCLabs/EtcPal (its platform layer)
                           https://github.com/ETCLabs/EtcPal

Pinned commits (upstream `main` snapshots, 2026-08):

  sACN   7470a8063889cb7f24ed58494f715a40d471a073  (2026-06-24)
  EtcPal c42039610fd5d054866e38258450ccec9a06badb  (2026-08-06)

What is included — only what the server compiles:

  sacn/include/         public headers (C API under sacn/, cpp/ wrappers
                        kept for painless upstream diffs, not compiled)
  sacn/src/sacn/        library sources + private headers (mocks excluded)
  etcpal/include/       etcpal core headers
  etcpal/include/os/    macos + linux os-layer headers
  etcpal/src/etcpal/    core sources (+ md5/sha1 third-party bits)
  etcpal/src/os/        macos + linux os-layer sources

Excluded upstream trees: cmake/, tools/, docs/, examples/, tests/,
external/, src/sacn_mock/. Windows/FreeRTOS/lwIP/Zephyr os layers were
dropped from THIS snapshot to keep it lean — re-add `src/os/freertos`
+ `cmake/net/lwip.cmake` equivalents from upstream when porting the
server to ESP32 (EtcPal supports them).

License: Apache 2.0 for both (see LICENSE in each directory; see also
ThirdPartySoftware.txt). The build compiles these trees with warnings
relaxed (`-w`), like mongoose.
