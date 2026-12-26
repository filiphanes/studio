/** dmx-host for the tests that start it: the installed one, or the one DMX_HOST_BIN names (a build not installed yet). */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BIN } from '../../../test/helpers/browser-harness.mjs';

const EXT = fileURLToPath(new URL('..', import.meta.url));
const TARGET = path.join('bin', `${process.platform}-${{ x64: 'amd64', arm64: 'arm64' }[process.arch]}`, 'dmx-host');
export const HOST_BIN = path.resolve(process.env.DMX_HOST_BIN ?? path.join(EXT, TARGET));
export const SKIP = !fs.existsSync(BIN) ? `${BIN} not found; run cargo dist` : !fs.existsSync(HOST_BIN) ? `${HOST_BIN} not found; run make -C ext/dmx/engine` : undefined;

/** Copies ext/dmx with that dmx-host into `extDir`, without the engine's sources (a hub does not follow a symlinked folder). */
export async function copyExtension(extDir) {
  const to = path.join(extDir, 'dmx');
  await fsp.cp(EXT, to, { recursive: true, filter: (src) => !src.startsWith(path.join(EXT, 'engine')) && !src.startsWith(path.join(EXT, 'test')) });
  if (process.env.DMX_HOST_BIN) await fsp.copyFile(HOST_BIN, path.join(to, TARGET));
  return to;
}
