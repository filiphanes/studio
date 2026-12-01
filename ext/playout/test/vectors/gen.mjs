#!/usr/bin/env node
/**
 * Generates the checked-in vector fixtures (GSTREAMER.md §3 T05):
 *
 *   ext/playout/test/vectors/easing.json    — every easing name evaluated at t = 0, 0.1, …, 1;
 *   ext/playout/test/vectors/transport.json — transport cases of
 *                                 { live, now, duration, expected: { elapsed, limit, ended } },
 *                                 computed with public/media-channel.js and covering paused,
 *                                 speed, loop, in/out trims and past-the-end playback.
 *
 * The engine's Rust ports (tween.rs, transport.rs) are tested against these files. The run
 * is deterministic — no clock, no randomness — so two runs write byte-identical files;
 * re-run `node ext/playout/test/vectors/gen.mjs` whenever ext/playout/easing.js or the case list changes
 * and commit the result. The file is a plain script: `npm test` does not collect it
 * (the test-runner name patterns never match gen.mjs), so a test run never rewrites the
 * fixtures.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { EASINGS, ease } from '../../easing.js';
import { mediaElapsed, mediaEnded, mediaLimit } from '../../../public/media-channel.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));

// ── easing.json: every name at t = 0, 0.1, …, 1 ───────────────────────────────────────────

if (EASINGS.length !== 41) throw new Error(`expected 41 easings, got ${EASINGS.length}`);
const ts = Array.from({ length: 11 }, (_, i) => i / 10);
const easing = {
  ts,
  values: Object.fromEntries(EASINGS.map((name) => [name, ts.map((t) => ease(name, t))])),
};

// ── transport.json: { live, now, duration, expected } cases ───────────────────────────────
// `duration` is the fallbackDuration argument (the loaded element's duration, 0 when
// unknown); `now` is hub ms. The `clip` helper is a plain media-channel live record.

const T = 1764150000000;
const clip = (over = {}) => ({
  file: 'clip.mp4', title: 'Clip', itemKind: 'video', blank: false, paused: false,
  position: 2, startedAt: T, start: 0, end: 0, loop: false, volume: 100, speed: 1,
  duration: 10, ...over,
});

const cases = [
  // plain playback
  { live: clip(), now: T + 3000, duration: 0 },
  { live: clip(), now: T, duration: 0 },
  { live: clip(), now: T + 250, duration: 0 },
  { live: clip(), now: T - 5000, duration: 0 }, // clock skew never rewinds
  { live: clip({ startedAt: 0 }), now: T + 50000, duration: 0 }, // legacy record
  { live: { file: 'clip.mp4', paused: false, position: 2, speed: 1, duration: 10 }, now: T + 5000, duration: 0 }, // no startedAt
  { live: clip({ paused: true, position: 3.5 }), now: T + 60000, duration: 0 },
  { live: clip({ blank: true, position: 3.5 }), now: T + 60000, duration: 0 },
  { live: clip({ file: null, title: '', itemKind: null, position: 9 }), now: T + 5000, duration: 0 }, // no file
  { live: {}, now: T, duration: 0 },
  { live: clip({ position: -3 }), now: T + 1000, duration: 0 },
  { live: { file: 'clip.mp4', position: 2, startedAt: T, paused: false }, now: T + 3000, duration: 0 }, // unknown length

  // speed
  { live: clip({ speed: 2 }), now: T + 3000, duration: 0 },
  { live: clip({ speed: 0.5 }), now: T + 3000, duration: 0 },
  { live: clip({ speed: 0.25 }), now: T + 3000, duration: 0 }, // clamp low
  { live: clip({ speed: 4, duration: 100 }), now: T + 3000, duration: 0 }, // clamp high
  { live: clip({ speed: 10, duration: 100 }), now: T + 3000, duration: 0 }, // clamped to 4
  { live: clip({ speed: 0 }), now: T + 3000, duration: 0 }, // clamped to 0.25
  { live: clip({ speed: -1 }), now: T + 3000, duration: 0 }, // clamped to 0.25
  { live: clip({ paused: true, position: 3, speed: 3 }), now: T + 3000, duration: 0 },
  { live: clip({ speed: 2.5, duration: 0 }), now: T + 3000, duration: 30 },

  // loop
  { live: clip({ loop: true, position: 8 }), now: T + 4000, duration: 0 },
  { live: clip({ loop: true, position: 5 }), now: T + 5000, duration: 0 }, // wraps at exactly the limit
  { live: clip({ loop: true, position: 8 }), now: T + 32000, duration: 0 }, // several wraps
  { live: clip({ loop: true, start: 2, end: 6 }), now: T + 3000, duration: 0 }, // inside the trim
  { live: clip({ loop: true, start: 2, end: 6 }), now: T + 5000, duration: 0 }, // wraps at the trim out
  { live: clip({ loop: true, start: 2, end: 6 }), now: T + 4000, duration: 0 }, // wraps to exactly the trim in
  { live: clip({ loop: true, position: 8, duration: 0 }), now: T + 4000, duration: 10 },
  { live: clip({ loop: true, paused: true, position: 4 }), now: T + 4000, duration: 0 },
  { live: clip({ loop: true, position: 1, end: 0, duration: 0 }), now: T + 100000, duration: 0 }, // no limit: never wraps
  { live: clip({ loop: true, position: 1, start: 5, end: 3 }), now: T + 3000, duration: 0 }, // end < start: no limit
  { live: clip({ loop: true, start: 2, end: 6, speed: 2 }), now: T + 2000, duration: 0 },

  // in/out trims
  { live: clip({ start: 2, end: 6 }), now: T + 1000, duration: 0 },
  { live: clip({ start: 2, end: 6, position: 0 }), now: T + 1000, duration: 0 }, // clamped up to the trim in
  { live: clip({ end: 20 }), now: T + 1000, duration: 0 }, // out beyond the file duration
  { live: clip({ end: 20, duration: 0 }), now: T + 1000, duration: 0 }, // duration unknown: out stands
  { live: clip({ start: 3, end: 3, position: 1 }), now: T + 1000, duration: 0 }, // end == start: no limit
  { live: clip({ start: 5, end: 3, position: 1 }), now: T + 1000, duration: 0 }, // end < start: no limit
  { live: clip({ start: 2, position: 4 }), now: T + 1000, duration: 0 },
  { live: clip({ start: 2, end: 6, paused: true, position: 4 }), now: T + 1000, duration: 0 },
  { live: clip({ start: 2, end: 6, paused: true, position: 0 }), now: T + 1000, duration: 0 }, // a paused head is not clamped up
  { live: clip({ end: 20, duration: 0 }), now: T + 1000, duration: 10 }, // the element duration clamps the out

  // past the end
  { live: clip({ position: 9 }), now: T + 5000, duration: 0 }, // held at the end
  { live: clip({ paused: true, position: 10 }), now: T + 5000, duration: 0 }, // paused exactly on the end
  { live: clip({ paused: true, position: 9.9995 }), now: T + 5000, duration: 0 }, // inside the 1 ms ended threshold
  { live: clip({ paused: true, position: 9.998 }), now: T + 5000, duration: 0 }, // outside it
  { live: clip({ start: 2, end: 6, position: 5 }), now: T + 3000, duration: 0 }, // past the trim out
  { live: clip({ position: 4.5, duration: 0 }), now: T + 1000, duration: 5 }, // ended by the element duration
  { live: clip({ position: 4, end: 0, duration: 0 }), now: T + 100000, duration: 0 }, // unknown length never ends
  { live: clip({ blank: true, position: 10 }), now: T + 5000, duration: 0 }, // blanked on the end
  { live: clip({ position: 9 }), now: T + 1000, duration: 0 }, // playing exactly onto the end
  { live: clip({ file: null, title: '', itemKind: null, position: 10 }), now: T + 5000, duration: 0 }, // ended needs a file
];

if (cases.length < 40) throw new Error(`expected at least 40 transport cases, got ${cases.length}`);
const transport = cases.map(({ live, now, duration }) => ({
  live,
  now,
  duration,
  expected: {
    elapsed: mediaElapsed(live, now, duration),
    limit: mediaLimit(live, duration),
    ended: mediaEnded(live, now, duration),
  },
}));

// ── write, deterministically ──────────────────────────────────────────────────────────────

const write = (name, value) => writeFileSync(path.join(DIR, name), `${JSON.stringify(value, null, 2)}\n`);
write('easing.json', easing);
write('transport.json', transport);
console.log(`ext/playout/test/vectors/easing.json: ${EASINGS.length} easings × ${ts.length} points`);
console.log(`ext/playout/test/vectors/transport.json: ${transport.length} cases`);
