/**
 * What a recording by track is made of: the keys, the formats and names of its files. The backend (server/tracks.js) and the Tracks
 * panel share it.
 */
export const CONFIG = 'config/playout/recording';
/** Everything else is under one word, which is no channel's id then (sdk/node/channels.js). */
export const PREFIX = 'playout/recording/';
export const TRACK = `${PREFIX}track/`;
export const STATE = `${PREFIX}state`;
export const DEVICES = `${PREFIX}devices`;
export const WANTED = `${PREFIX}wanted`;
export const WAVEFORM = 'playout/@waveform';
export const WATCH = 'playout/@watchtracks';

/**
 * What a track can be written as. `kbps`: what a channel takes at 48 kHz, for FLAC a guess (`about`), it depends on the sound; `encoders`: the
 * engine's elements for it, the first it has is used, none: every engine can; `chain(encoder, channels)`: what stands between
 * the sound and the file. A desk sends 24 bits, and 24 or more keep all of them. The engine makes a plain WAV of an RF64 that ends below 4 GB,
 * where a WAV cannot go on (capture.rs). An m4a is written in fragments, so that a file whose end was never written (a power cut) plays up to there.
 */
const pcm = (format) => `audioconvert${format === 'S16LE' ? '' : ' dithering=none'} ! audio/x-raw,format=${format}`;
const wav = (bits, format, label = `WAV ${bits} bit`) => ({ label, ext: 'wav', kbps: 48 * bits, chain: () => `${pcm(format)} ! wavenc ! audio/x-rf64` });
const flac = (bits, kbps) => ({ label: `FLAC ${bits} bit`, ext: 'flac', kbps, about: true, encoders: ['flacenc'], chain: (encoder) => `${pcm(`S${bits}LE`)} ! ${encoder}` });
const opus = (kbps) => ({ label: `Opus ${kbps} kb/s`, ext: 'opus', kbps, fixed: true, encoders: ['opusenc'], chain: (encoder, channels) => `audioconvert ! audioresample ! audio/x-raw,rate=48000 ! ${encoder} bitrate=${kbps * 1000 * channels} ! oggmux` });
const aac = (kbps) => ({ label: `AAC ${kbps} kb/s`, ext: 'm4a', kbps, fixed: true, encoders: ['avenc_aac', 'fdkaacenc', 'voaacenc'], chain: (encoder, channels) => `audioconvert ! audioresample ! ${encoder} bitrate=${kbps * 1000 * channels} ! aacparse ! mp4mux fragment-duration=2000 fragment-mode=first-moov-then-finalise` });
export const FORMATS = {
  wav24: wav(24, 'S24LE'),
  wav16: wav(16, 'S16LE'),
  wav32: wav(32, 'F32LE', 'WAV 32 bit float'),
  flac24: flac(24, 650),
  flac16: flac(16, 270),
  opus64: opus(64),
  opus96: opus(96),
  opus128: opus(128),
  aac128: aac(128),
  aac192: aac(192),
  aac256: aac(256),
};
export const DEFAULT_FORMAT = 'flac24';

/** What an hour of `channels` channels at `rate` takes: `7.5 GB`, `~14 GB`, `230 MB`. */
export function sizeOf({ kbps, about, fixed }, channels, rate = 48_000) {
  const mb = ((kbps * (fixed ? 1 : rate / 48_000) * channels) / 8 / 1000) * 3600;
  const [size, unit] = mb < 1000 ? [mb, 'MB'] : [mb / 1000, 'GB'];
  return `${about ? '~' : ''}${Number(size.toPrecision(2))} ${unit}`;
}

/** How many channels a device has, from the caps the engine lists: the first fixed number, else the most it takes. */
export function channelsOf(caps = []) {
  let most = 0;
  for (const text of caps) {
    const [, fixed, range] = /\bchannels=(?:\(int\))?\s*(?:(\d+)|\[\s*\d+,\s*(\d+)\s*\])/.exec(text) ?? [];
    if (fixed) return Number(fixed);
    if (range) most = Math.max(most, Number(range));
  }
  return most;
}

/** A device the engine lists as the `gst-launch` text that opens it. */
export function sourceOf({ element, props = {} }) {
  const quoted = (value) => (typeof value === 'string' ? `"${value.replace(/[\\"]/g, '\\$&')}"` : value);
  return [element, ...Object.entries(props).map(([name, value]) => `${name}=${quoted(value)}`)].join(' ');
}

/**
 * The tracks of a device with `count` channels: `{ n, channels, name, on, stereo }`. One that is `stereo` takes the next channel
 * along, which has no track of its own then. `held(n)` is what `playout/recording/track/<n>` holds.
 */
export function tracksOf(held, count) {
  const out = [];
  for (let n = 1; n <= count; n++) {
    const { name = '', on = true, stereo = false } = held(n) ?? {};
    const pair = stereo && n < count;
    out.push({ n, channels: pair ? [n, n + 1] : [n], name, on, stereo: pair });
    if (pair) n++;
  }
  return out;
}

export const two = (n) => String(n).padStart(2, '0');

/** `01 Kick.flac`, `05-06 Keys.flac`: in the order of the channels wherever files are sorted by name. */
export function fileOf({ channels, name }, ext) {
  const clean = name.normalize('NFC').replace(/[\\/:*?"<>|\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').slice(0, 60).replace(/[. ]+$/, '').trim();
  return `${channels.map(two).join('-')}${clean && ` ${clean}`}.${ext}`;
}
