/**
 * What would let this machine down in the middle of a show, whatever is on air: a display or the machine going to
 * sleep, a disk nearly full. macOS and Windows say when they sleep; elsewhere only the disk is checked.
 */
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import { promisify } from 'node:util';

const run = async (file, args) => (await promisify(execFile)(file, args, { encoding: 'utf8', timeout: 5000, windowsHide: true })).stdout;
/** Less free space than this is reported: an hour of recording takes more. */
const DISK_LOW_GB = 10;

/**
 * `pmset -g` → minutes without input until { display, system } sleep, 0 for never. The setting counts, not what holds
 * the machine awake at the moment (a video playing, an update): that may end during the show.
 */
export function parsePmset(text) {
  const minutes = (name) => Number(new RegExp(`^\\s*${name}\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0);
  return { display: minutes('displaysleep'), system: minutes('sleep') };
}

/** `powercfg /q` of one setting → minutes on mains power: the last two values are seconds, on mains then on battery. */
export function parsePowercfg(text) {
  const values = text.match(/0x[0-9a-f]{8}/gi) ?? [];
  return values.length < 2 ? 0 : Math.round(Number(values.at(-2)) / 60);
}

async function sleepAfter() {
  if (process.platform === 'darwin') return parsePmset(await run('/usr/bin/pmset', ['-g']));
  if (process.platform === 'win32') {
    const minutes = async (group, setting) => parsePowercfg(await run('powercfg.exe', ['/q', 'SCHEME_CURRENT', group, setting]));
    return { display: await minutes('SUB_VIDEO', 'VIDEOIDLE'), system: await minutes('SUB_SLEEP', 'STANDBYIDLE') };
  }
  return { display: 0, system: 0 };
}

/** → [{ code, …what its text names }], codes of the catalog (`check.<code>`). `folders`: where the show writes. */
export async function machineProblems(folders) {
  const out = [];
  const { display, system } = await sleepAfter();
  if (display) out.push({ code: 'display-sleep', minutes: display });
  if (system) out.push({ code: 'system-sleep', minutes: system });
  const disks = new Set();
  for (const folder of folders) {
    const { dev } = await fsp.stat(folder);
    if (disks.has(dev)) continue;
    disks.add(dev);
    const { bavail, bsize } = await fsp.statfs(folder);
    const gb = (bavail * bsize) / 1e9;
    if (gb < DISK_LOW_GB) out.push({ code: 'disk-low', gb: gb.toFixed(1), folder });
  }
  return out;
}
