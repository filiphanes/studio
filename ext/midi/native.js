/**
 * The MIDI ports of this machine through RtMidi: the prebuilt binaries of `@julusian/midi` (THIRD_PARTY.md), loaded
 * without its JavaScript, which only adds a parser and stream helpers. An `Input` calls back with (seconds, bytes) for
 * every message, an `Output` takes a Buffer in `sendMessage`; ports are numbers that change whenever a device comes or goes, so a port is known by its name.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The binding: `{ Input, Output }`. Throws where there is none, or where its system library (Linux: ALSA) is missing. */
export function loadMidi() {
  const platform = `${process.platform}-${process.arch}`;
  const file = fileURLToPath(new URL(`./vendor/julusian-midi-3.9.0/prebuilds/midi-${platform}/node-napi-v7.node`, import.meta.url));
  if (!fs.existsSync(file)) throw new Error(`no MIDI library for ${platform}`);
  const addon = { exports: {} };
  process.dlopen(addon, file);
  return addon.exports;
}

/** ALSA's name of a port, without its numbers, which are others after the next plug: "Pad:Pad MIDI 1 20:0" → "Pad MIDI 1". */
function plain(name) {
  const [, client, port] = /^(.*?):(.*?) \d+:\d+$/.exec(name) ?? [];
  if (port === undefined) return name;
  return port.startsWith(client) ? port : `${client} ${port}`;
}

/**
 * The ports of an `Input` or `Output`: `[{ index, name, raw }]`. Two devices of one make have one name; the second is
 * "<name> (2)", in the system's order. Left out are a port without a name, which is just going, and on Linux the ends of
 * RtMidi's own connections, which ALSA lists as ports.
 */
export function portsOf(handle, platform = process.platform) {
  const seen = new Map();
  const ports = [];
  const count = handle.getPortCount();
  for (let index = 0; index < count; index++) {
    const raw = handle.getPortName(index);
    if (!raw || (platform === 'linux' && /:RtMidi (Input|Output) \d+:\d+$/.test(raw))) continue;
    const name = platform === 'linux' ? plain(raw) : raw;
    const nth = (seen.get(name) ?? 0) + 1;
    seen.set(name, nth);
    ports.push({ index, name: nth === 1 ? name : `${name} (${nth})`, raw });
  }
  return ports;
}
