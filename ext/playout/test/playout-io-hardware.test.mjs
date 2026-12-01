/**
 * Hardware/runtime-gated I/O tests for STROM.md ST10 (NDI) and ST11 (DeckLink).
 *
 * These launch real pipelines, so they are off unless the machine has the runtime **and** an operator says so:
 *
 *   PLAYOUT_IO_HARDWARE=1 node --test ext/playout/test/playout-io-hardware.test.mjs
 *
 * Without the variable (or without the GStreamer factories) every test skips with the missing piece in its
 * message, so `npm test` stays green on a developer machine and CI. NDI needs the NDI runtime (NDI Tools/SDK)
 * and gst-plugin-ndi; DeckLink needs Blackmagic's Desktop Video driver, the gst-plugins-bad DeckLink plugin and a
 * card. The graph shapes themselves are covered by ext/playout/test/playout-graphs.test.mjs without any hardware.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';

const ENABLED = process.env.PLAYOUT_IO_HARDWARE === '1';

function hasFactory(name) {
  const probe = spawnSync('gst-inspect-1.0', [name], { encoding: 'utf8' });
  return probe.status === 0;
}

/** The DeckLink device provider lists a card; without one the sink fails at its first state change. */
function hasDecklinkDevice() {
  const probe = spawnSync('gst-device-monitor-1.0', ['Video/Source'], { encoding: 'utf8', timeout: 10_000 });
  return probe.status === 0 && /decklink/i.test(probe.stdout ?? '');
}

const NDI_READY = ENABLED && ['ndisrc', 'ndisrcdemux', 'ndisinkcombiner', 'ndisink'].every(hasFactory);
const DECKLINK_READY = ENABLED && ['decklinkvideosrc', 'decklinkvideosink', 'decklinkaudiosrc', 'decklinkaudiosink'].every(hasFactory) && hasDecklinkDevice();
const NDI_SKIP = NDI_READY ? undefined : 'NDI hardware/runtime not available: set PLAYOUT_IO_HARDWARE=1 and install the NDI runtime (gst-inspect-1.0 ndisrc)';
const DECKLINK_SKIP = DECKLINK_READY ? undefined : 'DeckLink hardware/driver not available: set PLAYOUT_IO_HARDWARE=1, install Blackmagic Desktop Video and the DeckLink plugin, and connect a card';

/** Runs `gst-launch-1.0 <args>` for `ms`, then interrupts it; returns its stdout/stderr. */
async function launch(args, ms = 8000) {
  const child = spawn('gst-launch-1.0', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  await new Promise((resolve) => setTimeout(resolve, ms));
  child.kill('SIGINT');
  const result = await exited;
  return { ...result, out, err };
}

test('NDI loopback: a pipeline publishes and receives a named NDI stream', { timeout: 30_000, skip: NDI_SKIP }, async (t) => {
  const result = await launch([
    '-e',
    // the sender: the graph an NDI output builds around ndisink (raw UYVY, no encoder)
    'videotestsrc', 'is-live=true', 'num-buffers=100',
    '!', 'video/x-raw,format=UYVY,width=640,height=360,framerate=30/1',
    '!', 'ndisink', 'ndi-name=Studio Hub ST10 Test',
    // the receiver: the graph an NDI input builds around ndisrc and ndisrcdemux
    'ndisrc', 'ndi-name=Studio Hub ST10 Test',
    '!', 'ndisrcdemux', 'name=d', 'd.video', '!', 'fakesink', 'd.audio', '!', 'fakesink',
  ]);
  // The plugin can be installed while the NDI SDK it loads at runtime is not: that is unavailable, not a failure.
  if (/Failed loading NDI SDK/i.test(result.err)) return t.skip('NDI SDK/runtime not installed: gst-plugin-ndi is present but cannot load the NDI SDK');
  assert.ok(!/ERROR|not-negotiated|no element/i.test(result.err), `gst-launch reported an error:\n${result.err}`);
  assert.match(`${result.out}\n${result.err}`, /PLAYING|Pipeline is live/, 'the pipeline reached PLAYING');
});

test('DeckLink output: video and audio reach the card in a mode the sink accepts', { timeout: 30_000, skip: DECKLINK_SKIP }, async () => {
  const result = await launch([
    '-e',
    'videotestsrc', 'is-live=true', 'num-buffers=100', 'pattern=black',
    '!', 'video/x-raw,format=UYVY,width=1920,height=1080,framerate=25/1,interlace-mode=progressive',
    '!', 'decklinkvideosink', 'device-number=0', 'mode=1080p25', 'video-format=8bit-yuv',
    'audiotestsrc', 'is-live=true', 'num-buffers=1000', 'wave=silence',
    '!', 'audio/x-raw,format=S16LE,layout=interleaved,rate=48000,channels=2',
    '!', 'decklinkaudiosink', 'device-number=0', 'async=false',
  ]);
  assert.ok(!/ERROR|not-negotiated|no element/i.test(result.err), `gst-launch reported an error:\n${result.err}`);
  assert.match(`${result.out}\n${result.err}`, /PLAYING|Pipeline is live/, 'the pipeline reached PLAYING');
});

test('DeckLink input: the card delivers video and audio (the source is always created)', { timeout: 30_000, skip: DECKLINK_SKIP }, async () => {
  const result = await launch([
    '-e',
    'decklinkvideosrc', 'device-number=0', 'mode=auto', 'connection=auto', 'video-format=auto',
    '!', 'fakesink',
    'decklinkaudiosrc', 'device-number=0', 'connection=auto', 'channels=2',
    '!', 'fakesink',
  ]);
  assert.ok(!/ERROR|not-negotiated|no element/i.test(result.err), `gst-launch reported an error:\n${result.err}`);
  assert.match(`${result.out}\n${result.err}`, /PLAYING|Pipeline is live/, 'the pipeline reached PLAYING');
});
