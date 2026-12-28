# Third-party code in `ext/novastar`

NovaStar publishes no protocol for arranging a screen. It is known from
[sarakusha/novastar](https://github.com/sarakusha/novastar), a library that was made by studying NovaLCT. Everything in
`vendor/novastar-3.5.0` is that library with what it needs, in one file, so that nothing is installed or compiled on a show machine.

| | [@novastar/screen](https://github.com/sarakusha/novastar) | [node-usb](https://github.com/node-usb/node-usb) with [libusb](https://libusb.info) | [node-serialport](https://github.com/serialport/node-serialport) |
| --- | --- | --- | --- |
| What | the protocol, screens and receiving cards; `@novastar/usb` 0.1.0 is its USB transport | the USB ports | the serial ports |
| Version | 3.5.0 | 2.19.2, libusb 1.0.30 | 13.0.0 (`@serialport/bindings-cpp` 13.0.0) |
| License | **MIT** | **MIT**, and **LGPL-2.1-or-later** for libusb: [`LICENSE-libusb`](vendor/novastar-3.5.0/LICENSE-libusb) | **MIT** |
| Files | `novastar.cjs` | `usb-<platform>.node` | `serialport-<platform>.node` |

[`LICENSE`](vendor/novastar-3.5.0/LICENSE) has the notice of every package inside `novastar.cjs`, 50 of them: MIT, ISC (`once`, `wrappy` and
others) and BSD-3-Clause (`@zip.js/zip.js`). The source of the libusb in the binaries is the folder `libusb` of the npm package `usb` 2.19.2.

**Worth knowing:** `@novastar/native`, a part of the library, is generated from decompiled parts of NovaLCT. Its author publishes it under
MIT; NovaStar has not said anything of it here.

**How it was built.** In an empty folder, `npm install --ignore-scripts @novastar/screen@3.5.0 @novastar/usb@0.1.0 serialport@13.0.0`, then esbuild
0.28.2 (`bundle`, `platform: 'node'`, `format: 'cjs'`, `target: 'node22'`, `external: ['iconv-lite', 'supports-color']`, and to halve its size `minify`, `keepNames`, `legalComments: 'none'`: the notices are in `LICENSE`) on this file:

```js
export { Connection, Request, Session } from '@novastar/codec';
export { ComplexLEDDisplayInfo } from '@novastar/native/ComplexLEDDisplayInfo';
export { GraphicsDVIPortInfo } from '@novastar/native/GraphicsDVIPortInfo';
export { ScanBoardRegionInfo } from '@novastar/native/ScanBoardRegionInfo';
export { StandardLEDDisplayInfo } from '@novastar/native/StandardLEDDisplayInfo';
export { makeStruct } from '@novastar/native/common';
export { ScreenConfigurator, decodeReceivingCardConfig, decodeScreenConfig, encodeReceivingCardConfig, encodeScreenConfig, getScreenCabinets } from '@novastar/screen';
// Evaluated on first use: each loads a native library.
export const loadUsb = () => require('@novastar/usb');
export const loadSerialPort = () => require('serialport').SerialPort;
```

An esbuild plugin puts this in the place of `node-gyp-build`, once with `usb` and once, for `@serialport/bindings-cpp`, with `serialport`:

```js
const { join } = require('node:path');
module.exports = () => {
  const addon = { exports: {} };
  process.dlopen(addon, join(__dirname, `usb-${process.platform}-${process.arch}.node`));
  return addon.exports;
};
```

The `.node` files are the packages' own `prebuilds`, unmodified, for the platforms Studio Hub is released for: Linux with glibc (arm64, x64), Windows
(x64) and macOS on Apple Silicon, whose part is taken from the universal files with `lipo -thin arm64`. Without its files, a Mac with an Intel processor
reaches a processor over Ethernet only. They are stripped as published, or nearly: stripping the Mac's again saves half a percent.

**Checked:** npm's SHA-512 of `@novastar/screen` 3.5.0 is
`dHXfA+lUtgeOizRYVCz5wLHFQ/s4wMiFVDQ3KPtyAnXhxRaEHzexo6IW0WxvidOtbtiwMQaRxaDMeQtUYMDE0A==`, of `@novastar/usb` 0.1.0
`drhmhWEBTl/NF+gDwyU3lFzNJlj44e0V7cjAMYXJptniV/v4b90fHLzfCLyGc0nqSQrElUNLrZVs4OhJ/wjd5A==`, of `usb` 2.19.2
`uBrNQO5H1LLlMOpt37lzj77GdIxOLM841CLHdmqteWDNQ9jv86kE/sFmNRcr3kH92wILuu0OSTPx0WUjwig8dQ==` and of `@serialport/bindings-cpp` 13.0.0
`r25o4Bk/vaO1LyUfY/ulR6hCg/aWiN6Wo2ljVlb4Pj5bqWGcSRC4Vse4a9AcapuAu/FeBzHCbKMvRQeCuKjzIQ==`.

**To update:** do the same with new versions in `vendor/novastar-<version>/`, change the path in `link.js`, here and in `REUSE.toml`, and run
`node test/run.mjs ext/novastar/test`. `processor.js` replaces one method of the library (`ReadSenderScreenConfigInfo`): see that it is still called.

**On Linux** the USB library needs the system's `libudev.so.1`.

## Not copied

The VX family's commands for test pictures and presets (`models.js`, `REG.vx…` in `processor.js`) are written after the tables of
[companion-module-novastar-controller](https://github.com/bitfocus/companion-module-novastar-controller) (MIT, © 2020 Bitfocus AS).
