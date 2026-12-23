/**
 * A MIDI device for the tests: a virtual port each way in a process of its own, which goes with the process as a device
 * goes with its cable. `got` is what it was sent. macOS and Linux (ALSA) have such ports; Windows does not.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadMidi } from '../native.js';

const FILE = fileURLToPath(import.meta.url);

/** Why there can be no virtual port here, or false. */
export function noPorts() {
  if (process.platform === 'win32') return 'Windows has no virtual MIDI ports';
  try {
    new (loadMidi().Input)(() => {}).destroy();
    return false;
  } catch (err) {
    return `no MIDI here: ${err.message}`;
  }
}

export async function plugIn(t, name) {
  const child = spawn(process.execPath, [FILE, name], { stdio: ['pipe', 'pipe', 'inherit'] });
  const got = [];
  let up;
  const ready = new Promise((resolve) => (up = resolve));
  createInterface({ input: child.stdout }).on('line', (line) => (line === 'up' ? up() : got.push(JSON.parse(line))));
  await ready;
  const unplug = async () => {
    if (child.exitCode !== null) return;
    child.stdin.end();
    await once(child, 'exit');
  };
  t.after(unplug);
  return { got, unplug, send: (...messages) => child.stdin.write(messages.map((m) => `${JSON.stringify(m)}\n`).join('')) };
}

if (process.argv[1] === FILE) {
  const out = new (loadMidi().Output)();
  const heard = new (loadMidi().Input)((_seconds, bytes) => process.stdout.write(`${JSON.stringify([...bytes])}\n`));
  heard.openVirtualPort(process.argv[2]);
  out.openVirtualPort(process.argv[2]);
  process.stdout.write('up\n');
  let rest = '';
  process.stdin.on('data', (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) out.sendMessage(Buffer.from(JSON.parse(line)));
  });
  process.stdin.on('end', () => {
    out.destroy();
    heard.destroy();
    process.exit(0);
  });
}
