/**
 * The playout graph builders (GSTREAMER.md §2.3, §2.5, T21): every graph kind with snapshot-style checks of the
 * factories, the key props and the links; every link endpoint names an element of its graph and follows the
 * engine's endpoint grammar (ext/gst/engine/src/graph.rs); the encoder choice under fake engine statuses for
 * macOS, Windows, Linux and a software-only GPU; and graphs.js doing no I/O.
 *
 *   node --test test/playout-graphs.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  channelGraph,
  chooseEncoder,
  colorArgb,
  decklinkFramerate,
  decklinkInterlace,
  DECKLINK_MODES,
  ENCODERS,
  fileUri,
  fraction,
  GraphError,
  inputGraph,
  inputRecordProblem,
  NDI_CONNECT_TIMEOUT_MS,
  NDI_TIMEOUT_MS,
  outputGraph,
  outputRecordProblem,
  pageUrl,
  parseSrtUri,
  platformOf,
  producerGraph,
  SRT_DEFAULT_LATENCY,
  srtQueueTime,
  subGraph,
} from '../ext/playout/server/graphs.js';
import { inputHold, inputTransport, inputTransportKey, inputVolumeKey } from '../ext/playout/server/transport.js';
import { layerPad } from '../ext/playout/server/names.js';

const SOURCE = fs.readFileSync(new URL('../ext/playout/server/graphs.js', import.meta.url), 'utf8');

/** Every graph built in this file, checked once more at the end. */
const built = [];

/** graph.rs `valid_element_name` and `Endpoint::parse`: `name`, `name.pad`, `name.tmpl_%u`, `name.video|audio`. */
const ELEMENT_RE = /^[a-z][a-z0-9_]*$/;
const endpoint = (text) => {
  const dot = text.indexOf('.');
  const element = dot < 0 ? text : text.slice(0, dot);
  const pad = dot < 0 ? null : text.slice(dot + 1);
  return { element, pad, media: pad === 'video' || pad === 'audio' };
};

/** The engine's reading of a spec: names, link endpoints that name elements, media pads only as sources. */
function checkSpec(key, spec, { mediaSinks = [] } = {}) {
  assert.match(key, /^gst\.graph\.[-_=a-zA-Z0-9]+$/, key);
  assert.equal(spec.owner, 'playout', `${key}: owner`);
  assert.ok(['playing', 'paused', 'null'].includes(spec.state), `${key}: state`);
  for (const [name, e] of Object.entries(spec.elements)) {
    assert.match(name, ELEMENT_RE, `${key}: element name ${name}`);
    assert.equal(typeof e.factory, 'string', `${key}: ${name}.factory`);
    if (e.props) for (const v of Object.values(e.props)) assert.ok(['string', 'number', 'boolean'].includes(typeof v), `${key}: ${name} prop type`);
    if (e.meter) for (const m of e.meter.elements) assert.equal(spec.elements[m]?.factory, 'level', `${key}: meter lists ${m}`);
  }
  for (const [from, to] of spec.links) {
    for (const end of [from, to]) {
      const { element } = endpoint(end);
      assert.ok(spec.elements[element], `${key}: link endpoint "${end}" names no element of the graph`);
    }
    const sink = endpoint(to);
    if (sink.media) assert.ok(mediaSinks.includes(to), `${key}: "${to}" is a media endpoint used as a sink (graph.rs: "a media pad can only be a source")`);
  }
  return spec;
}

/** The single graph of a builder's result, checked. */
function one(list, opts) {
  const graphs = list.filter((e) => !e.key.includes('.prop.'));
  assert.equal(graphs.length, 1, 'one graph');
  built.push({ ...graphs[0], opts });
  return checkSpec(graphs[0].key, graphs[0].value, opts);
}

const factories = (spec) => Object.fromEntries(Object.entries(spec.elements).map(([n, e]) => [n, e.factory]));
const throwsCode = (fn, code) => assert.throws(fn, (err) => err instanceof GraphError && err.code === code, `GraphError ${code}`);

const MAC = { gpu: { backend: 'metal', adapter: 'Apple M5', software: false }, browser: 'cef', display: { available: true }, elements: { appsink: true, autoaudiosink: true, vtenc_h264_hw: true, x264enc: true, avenc_aac: true, opusenc: true }, encoders: { video: ['x264enc'], audio: ['avenc_aac', 'opusenc'] } };
const LINUX = { gpu: { backend: 'vulkan', adapter: 'AMD', software: false }, browser: 'wpe', display: { available: true }, elements: { appsink: true, autoaudiosink: true, vah264enc: true, x264enc: true, voaacenc: true }, encoders: { video: ['x264enc'], audio: ['voaacenc'] } };
const WINDOWS = { gpu: { backend: 'dx12', adapter: 'NVIDIA', software: false }, browser: 'cef', display: { available: true }, elements: { appsink: true, autoaudiosink: true, nvh264enc: true, qsvh264enc: true, mfh264enc: true, x264enc: true, avenc_aac: true }, encoders: {} };

// ── inputs ──

test('srt input: fallbacksrc with the connection settings and the fixed latency in its uri', () => {
  const list = inputGraph('cam1', { name: 'Cam', order: 0, kind: 'srt', audio: { gain: 0, delay: 0 }, uri: 'srt://:9000', mode: 'listener', latency: 120, passphrase: 'pass word+1', streamid: '#!::r=live' }, MAC);
  assert.equal(list[0].key, 'gst.graph.playout=in=cam1');
  const spec = one(list);
  assert.deepEqual(factories(spec), { src: 'fallbacksrc', vconv: 'videoconvert', vcaps: 'capsfilter', vout: 'intersink', aconv: 'audioconvert', ares: 'audioresample', aout: 'intersink' });
  assert.equal(spec.elements.src.props.uri, 'srt://:9000?mode=listener&latency=120&passphrase=pass%20word%2B1&streamid=%23!%3A%3Ar%3Dlive');
  assert.equal(spec.elements.src.props.timeout, (2000 + 120) * 1e6, 'no data for 2 s plus the latency');
  assert.equal(spec.elements.src.props['restart-timeout'], 2000 * 1e6);
  assert.equal(spec.elements.src.props['retry-timeout'], Number.MAX_SAFE_INTEGER, 'never gives up');
  assert.equal(spec.elements.vout.props['producer-name'], 'in=cam1=v');
  assert.equal(spec.elements.aout.props['producer-name'], 'in=cam1=a');
  assert.match(spec.elements.vcaps.props.caps, /^video\/x-raw,format=\(string\)\{ RGBA, BGRA, NV12, I420 \},pixel-aspect-ratio=1\/1$/);
  assert.deepEqual(spec.links, [
    ['src.video', 'vconv'],
    ['vconv', 'vcaps'],
    ['vcaps', 'vout'],
    ['src.audio', 'aconv'],
    ['aconv', 'ares'],
    ['ares', 'aout'],
  ]);
  // A3: nothing grows the latency on its own.
  assert.ok(!JSON.stringify(spec).match(/auto|grow|drop-on-latency/i));
  // An existing query is kept, a repeated parameter replaced.
  const again = one(inputGraph('cam1', { kind: 'srt', uri: 'srt://10.0.0.5:9000?latency=999&pbkeylen=16', mode: 'caller', latency: 200 }, MAC));
  assert.equal(again.elements.src.props.uri, 'srt://10.0.0.5:9000?mode=caller&latency=200&pbkeylen=16');
});

test('rtsp input: rtspsrc, a decodebin on each RTP stream (A10), latency and protocols from transport; uri input passes its uri', () => {
  const links = [
    ['src.video', 'decv'],
    ['decv.video', 'vconv'],
    ['vconv', 'vcaps'],
    ['vcaps', 'vout'],
    ['src.audio', 'deca'],
    ['deca.audio', 'aconv'],
    ['aconv', 'ares'],
    ['ares', 'aout'],
  ];
  const tcp = one(inputGraph('door', { kind: 'rtsp', uri: 'rtsp://cam.local:554/stream', transport: 'tcp', latency: 300 }, MAC));
  assert.deepEqual(factories(tcp), { src: 'rtspsrc', decv: 'decodebin', vconv: 'videoconvert', vcaps: 'capsfilter', vout: 'intersink', deca: 'decodebin', aconv: 'audioconvert', ares: 'audioresample', aout: 'intersink' });
  assert.deepEqual(tcp.elements.decv, { factory: 'decodebin' }, 'decodebin takes no props');
  assert.deepEqual(tcp.elements.src.props, { location: 'rtsp://cam.local:554/stream', latency: 300, protocols: 'tcp' });
  assert.deepEqual(tcp.links, links);
  // Protocols: tcp for a tcp transport; otherwise UDP first with TCP as the fallback, never udp alone.
  const udp = one(inputGraph('door', { kind: 'rtsp', uri: 'rtsp://cam.local/stream', transport: 'udp' }, MAC));
  assert.deepEqual(udp.elements.src.props, { location: 'rtsp://cam.local/stream', latency: 200, protocols: 'udp+tcp' });
  assert.deepEqual(udp.links, links);
  const unset = one(inputGraph('door', { kind: 'rtsp', uri: 'rtsp://cam.local/stream' }, MAC));
  assert.equal(unset.elements.src.props.protocols, 'udp+tcp', 'no transport is udp+tcp too');
  const uri = one(inputGraph('web', { kind: 'uri', uri: 'https://example.com/live.m3u8' }, MAC));
  assert.equal(uri.elements.src.props.uri, 'https://example.com/live.m3u8');
  const srtUri = one(inputGraph('web', { kind: 'uri', uri: 'srt://1.2.3.4:5000', latency: 400 }, MAC));
  assert.equal(srtUri.elements.src.props.uri, 'srt://1.2.3.4:5000?latency=400', 'a uri input on srt:// takes the latency too');
  throwsCode(() => inputGraph('x', { kind: 'srt' }, MAC), 'invalid');
  throwsCode(() => inputGraph('x', { kind: 'srt', uri: 'rtsp://a/b' }, MAC), 'invalid');
  throwsCode(() => inputGraph('x', { kind: 'ndi', ndiName: 'Cam' }, MAC), 'unavailable');
  throwsCode(() => inputGraph('x', { kind: 'whip' }, MAC), 'unsupported');
});

test('networked inputs without a latency run at 200 ms (A10): srt in its uri and its timeout, rtsp as its property; uri keeps none', () => {
  const srt = one(inputGraph('cam2', { kind: 'srt', uri: 'srt://:9001', mode: 'listener' }, MAC));
  assert.equal(srt.elements.src.props.uri, 'srt://:9001?mode=listener&latency=200');
  assert.equal(srt.elements.src.props.timeout, (2000 + 200) * 1e6, 'no data for 2 s plus the latency');
  const rtsp = one(inputGraph('door2', { kind: 'rtsp', uri: 'rtsp://cam.local/stream' }, MAC));
  assert.equal(rtsp.elements.src.props.latency, 200);
  const uri = one(inputGraph('web', { kind: 'uri', uri: 'srt://1.2.3.4:5001' }, MAC));
  assert.equal(uri.elements.src.props.uri, 'srt://1.2.3.4:5001', 'a uri input keeps its current latency: none');
  assert.equal(uri.elements.src.props.timeout, 2000 * 1e6);
});

test('srt input options (ST12): rendezvous, passphrase, pbkeylen, streamid; the URI is validated and reconnects through fallbacksrc', () => {
  const list = inputGraph('cam3', { kind: 'srt', uri: 'srt://10.0.0.5:9000', mode: 'rendezvous', latency: 120, passphrase: '0123456789', pbkeylen: 24, streamid: 'live' }, MAC);
  const spec = one(list);
  assert.equal(spec.elements.src.factory, 'fallbacksrc');
  assert.equal(spec.elements.src.props.uri, 'srt://10.0.0.5:9000?mode=rendezvous&latency=120&passphrase=0123456789&pbkeylen=24&streamid=live');
  assert.equal(spec.elements.src.props.timeout, (2000 + 120) * 1e6);
  assert.equal(spec.elements.src.props['restart-timeout'], 2000 * 1e6);
  assert.equal(spec.elements.src.props['retry-timeout'], Number.MAX_SAFE_INTEGER);
  assert.equal(spec.elements.src.props['restart-on-eos'], true);
  // A listener binds every interface; a caller needs a host.
  assert.equal(one(inputGraph('cam3', { kind: 'srt', uri: 'srt://:9000', mode: 'listener' }, MAC)).elements.src.props.uri, 'srt://:9000?mode=listener&latency=200');
  throwsCode(() => inputGraph('cam3', { kind: 'srt', uri: 'srt://:9000' }, MAC), 'invalid');
  for (const uri of ['srt://host:9000?latency', 'srt://host:9000?pbkeylen=20', 'srt://host:9000?mode=serve', 'srt://host:9000?passphrase=short', 'srt://host', 'srt://host:9000?nope=1']) {
    throwsCode(() => inputGraph('cam3', { kind: 'srt', uri }, MAC), 'invalid');
  }
  throwsCode(() => inputGraph('cam3', { kind: 'srt', uri: 'srt://host:9000', latency: -1 }, MAC), 'invalid');
  throwsCode(() => inputGraph('cam3', { kind: 'srt', uri: 'srt://host:9000', pbkeylen: 20 }, MAC), 'invalid');
  // A uri input on srt:// is validated too; its own record latency (when it has one) wins over the URI's.
  const uriInput = one(inputGraph('web', { kind: 'uri', uri: 'srt://1.2.3.4:5000?latency=400&mode=listener&pbkeylen=16' }, MAC));
  assert.equal(uriInput.elements.src.props.uri, 'srt://1.2.3.4:5000?latency=400&mode=listener&pbkeylen=16');
  const overridden = one(inputGraph('web', { kind: 'uri', uri: 'srt://1.2.3.4:5000?latency=400', latency: 300 }, MAC));
  assert.equal(overridden.elements.src.props.uri, 'srt://1.2.3.4:5000?latency=300');
  throwsCode(() => inputGraph('web', { kind: 'uri', uri: 'srt://host:5000?latency=x' }, MAC), 'invalid');
});

test('media input: uridecodebin3 on its media channel’s file, its transport, and no graph without a file', () => {
  const live = { file: '/files/ograf/media/clip.mp4', paused: false, position: 2, startedAt: 1000, loop: true, start: 0, end: 0, duration: 10 };
  const list = inputGraph('playback', { kind: 'media', channel: 'main' }, MAC, [], { filesDir: '/tmp/files', live, hasAudio: true });
  assert.equal(list[0].key, 'gst.graph.playout=in=playback');
  const spec = one(list);
  const source = Object.values(spec.elements).find((e) => e.factory === 'uridecodebin3');
  assert.ok(source, 'a uridecodebin3 source');
  assert.equal(source.props.uri, 'file:///tmp/files/ograf/media/clip.mp4');
  assert.equal(spec.elements.vout.props['producer-name'], 'in=playback=v');
  assert.equal(spec.elements.aout.props['producer-name'], 'in=playback=a');
  // A still or a silent clip has no decoder audio pad (the backend's probe says so), so the graph publishes
  // silence: the layer's audio side always looks for `in=<i>=a`.
  const silent = one(inputGraph('still', { kind: 'media', channel: 'main' }, MAC, [], { filesDir: '/tmp/files', live: { ...live, file: 'ograf/media/still.jpg' }, hasAudio: false }));
  assert.equal(silent.elements.silence.factory, 'audiotestsrc');
  assert.equal(silent.elements.aout.props['producer-name'], 'in=still=a');
  // A still image has no transport: imagefreeze turns its single frame into a live stream, so a viewer that
  // connects after the decode still gets a picture (and a blank still has no graph).
  const stillLive = { ...live, file: 'ograf/media/still.png', itemKind: 'image', duration: 0, start: 0, end: 0, loop: false };
  const still = one(inputGraph('image', { kind: 'media', channel: 'main' }, MAC, [], { filesDir: '/tmp/files', live: stillLive, hasAudio: false }));
  const freeze = Object.values(still.elements).find((e) => e.factory === 'imagefreeze');
  assert.ok(freeze, 'an imagefreeze for a still');
  assert.equal(freeze.props['is-live'], true);
  assert.equal(still.elements.vout.props['producer-name'], 'in=image=v');
  assert.equal(still.elements.aout.props['producer-name'], 'in=image=a');
  const blank = one(inputGraph('blank', { kind: 'media', channel: 'main' }, MAC, [], { filesDir: '/tmp/files', live: { ...stillLive, blank: true }, hasAudio: false }));
  assert.ok(Object.values(blank.elements).some((e) => e.factory === 'videotestsrc' && e.props['foreground-color'] === 0xff000000), 'a blank still is black');
  assert.equal(blank.elements.vout.props['producer-name'], 'in=blank=v');
  // An audio file (MP3) has no video pad: a black picture keeps the layer's video side and the Multiview connected.
  const audioLive = { ...live, file: 'ograf/media/song.mp3', itemKind: 'audio', duration: 120 };
  const audio = one(inputGraph('music', { kind: 'media', channel: 'main' }, MAC, [], { filesDir: '/tmp/files', live: audioLive, hasAudio: true }));
  assert.ok(Object.values(audio.elements).some((e) => e.factory === 'uridecodebin3'), 'the audio decoder');
  assert.ok(Object.values(audio.elements).some((e) => e.factory === 'videotestsrc' && e.props['foreground-color'] === 0xff000000), 'a black picture');
  assert.equal(audio.elements.vout.props['producer-name'], 'in=music=v');
  assert.equal(audio.elements.aout.props['producer-name'], 'in=music=a');
  assert.ok(audio.links.some(([from, to]) => from.endsWith('.audio') && to === 'aconv'), 'the decoder audio into the audio branch');
  // No file (a blank channel, or no live record): no graph at all, so the input stays idle.
  assert.deepEqual(inputGraph('empty', { kind: 'media', channel: 'main' }, MAC, [], { filesDir: '/tmp/files', live: { ...live, file: null }, hasAudio: false }), []);
  assert.deepEqual(inputGraph('empty', { kind: 'media', channel: 'main' }, MAC, [], { filesDir: '/tmp/files' }), []);
  // The record needs a media channel id; the channel's existence is a runtime condition, not a write check.
  assert.equal(inputRecordProblem({ kind: 'media', channel: 'main' }), null);
  assert.match(inputRecordProblem({ kind: 'media' }) ?? '', /media channel/);
  assert.match(inputRecordProblem({ kind: 'media', channel: 'bad id' }) ?? '', /media channel/);
});

test('colour input: a live solid colour in a 16:9 frame, with silence for the layer audio branch', () => {
  const list = inputGraph('red', { kind: 'color', color: '#ff0000' }, MAC);
  assert.equal(list[0].key, 'gst.graph.playout=in=red');
  const spec = one(list);
  const src = spec.elements.src_color;
  assert.equal(src.factory, 'videotestsrc');
  assert.equal(src.props.pattern, 'solid-color');
  assert.equal(src.props['foreground-color'], 0xffff0000);
  assert.equal(src.props['is-live'], true);
  assert.equal(spec.elements.caps_color.props.caps, 'video/x-raw,format=BGRA,width=320,height=180,framerate=50/1');
  assert.equal(spec.elements.vout.props['producer-name'], 'in=red=v');
  assert.equal(spec.elements.silence.factory, 'audiotestsrc');
  assert.equal(spec.elements.silence.props.wave, 'silence');
  assert.equal(spec.elements.aout.props['producer-name'], 'in=red=a');
  // The record needs a valid colour; the schema checks the shape, the graph builder the value.
  assert.equal(inputRecordProblem({ kind: 'color', color: '#00ff0080' }), null);
  assert.match(inputRecordProblem({ kind: 'color' }) ?? '', /colour/);
  assert.match(inputRecordProblem({ kind: 'color', color: 'red' }) ?? '', /colour/);
});

test('media input transport: the channel’s live record, blank folded into paused, on the input graph’s key', () => {
  const live = { file: '/files/ograf/media/clip.mp4', blank: true, position: 3, startedAt: 5, speed: 2, loop: true, start: 1, end: 8, duration: 9 };
  assert.deepEqual(inputTransport({ kind: 'media' }, live), {
    file: '/files/ograf/media/clip.mp4',
    paused: true,
    position: 3,
    startedAt: 5,
    speed: 2,
    loop: true,
    start: 1,
    end: 8,
    duration: 9,
  });
  assert.equal(inputTransport({ kind: 'srt' }, live), null);
  assert.equal(inputTransport({ kind: 'media' }, { file: null }), null);
  // A still has no playhead: no transport, so the engine never seeks a zero-length media.
  assert.equal(inputTransport({ kind: 'media' }, { file: '/files/ograf/media/still.png', itemKind: 'image' }), null);
  assert.equal(inputTransport({ kind: 'media' }, { file: '/files/ograf/media/still.png' }), null);
  // An audio file does play: it keeps its transport (the black picture is live, the sound is driven).
  assert.ok(inputTransport({ kind: 'media' }, { file: '/files/ograf/media/song.mp3', itemKind: 'audio', paused: false, position: 0, startedAt: 1, loop: false, start: 0, end: 0, duration: 120 }));
  assert.equal(inputTransportKey('cam'), 'gst.graph.playout=in=cam.transport');
  // A non-looping video at its out point holds its last frame by looping a short tail, with the original origin
  // (so the derived transport is stable); the graph's own fader mutes that tail.
  const now = 20_000;
  const ended = { file: '/files/ograf/media/clip.mp4', itemKind: 'video', paused: false, position: 0, startedAt: 5_000, loop: false, start: 0, end: 0, duration: 10 };
  assert.equal(inputHold({ kind: 'media' }, ended, now), true);
  const hold = inputTransport({ kind: 'media' }, ended, now);
  assert.equal(hold.loop, true);
  assert.equal(hold.start, 9.96);
  assert.equal(hold.end, 10);
  assert.equal(hold.position, 9.96);
  assert.equal(hold.startedAt, 5_000, 'the original origin keeps the derived record stable');
  assert.equal(hold.paused, false);
  assert.equal(inputHold({ kind: 'media' }, { ...ended, loop: true }, now), false);
  assert.equal(inputHold({ kind: 'media' }, { ...ended, paused: true }, now), false);
  assert.equal(inputHold({ kind: 'media' }, { ...ended, itemKind: 'audio' }, now), false);
  assert.equal(inputHold({ kind: 'media' }, { ...ended, startedAt: now }, now), false, 'still playing');
  assert.equal(inputVolumeKey('playback'), 'gst.graph.playout=in=playback.prop.avol.audio');
});

test('device input: the device element with its props, video or audio by class', () => {
  const devices = [
    { id: 'v4l2-dev-video0', name: 'Cam', class: 'Video/Source', element: 'v4l2src', props: { device: '/dev/video0' }, caps: [] },
    { id: 'mic', name: 'Mic', class: 'Audio/Source', element: 'pulsesrc', props: { device: 'alsa_input.usb' }, caps: [] },
  ];
  const video = one(inputGraph('cam', { kind: 'device', device: 'v4l2-dev-video0' }, LINUX, devices));
  assert.deepEqual(video.elements.src, { factory: 'v4l2src', props: { device: '/dev/video0' } });
  assert.deepEqual(video.links, [
    ['src', 'vconv'],
    ['vconv', 'vcaps'],
    ['vcaps', 'vout'],
  ]);
  assert.equal(video.elements.vout.props['producer-name'], 'in=cam=v');
  const mode = one(inputGraph('cam', { kind: 'device', device: 'v4l2-dev-video0', deviceMode: '1920x1080@30' }, LINUX, devices));
  assert.deepEqual(mode.elements.mode, {
    factory: 'capsfilter',
    props: { caps: 'video/x-raw,width=1920,height=1080,framerate=30/1' },
  });
  assert.deepEqual(mode.links.slice(0, 4), [
    ['src', 'mode'],
    ['mode', 'vconv'],
    ['vconv', 'vcaps'],
    ['vcaps', 'vout'],
  ]);
  const audio = one(inputGraph('mic', { kind: 'device', device: 'mic' }, LINUX, devices));
  assert.deepEqual(factories(audio), { src: 'pulsesrc', aconv: 'audioconvert', ares: 'audioresample', aout: 'intersink' });
  assert.equal(audio.elements.aout.props['producer-name'], 'in=mic=a');
  throwsCode(() => inputGraph('cam', { kind: 'device', device: 'gone' }, LINUX, devices), 'no-device');
  throwsCode(() => inputGraph('cam', { kind: 'device', device: 'v4l2-dev-video0' }, LINUX, []), 'no-device');
});

// ── NDI (STROM.md ST10) ──

const NDI = { ...MAC, elements: { ...MAC.elements, ndisrc: true, ndisrcdemux: true, ndisinkcombiner: true, ndisink: true } };
const DECKLINK = { ...MAC, elements: { ...MAC.elements, decklinkvideosrc: true, decklinkvideosink: true, decklinkaudiosrc: true, decklinkaudiosink: true } };
const runtimeOf = (fn, code, runtime) => assert.throws(fn, (err) => err instanceof GraphError && err.code === code && err.runtime === runtime, `GraphError ${code} (${runtime})`);

test('ndi input: ndisrc → ndisrcdemux, the name/address, bandwidth and timeouts; a stream mode drops a branch', () => {
  const spec = one(inputGraph('cam', { kind: 'ndi', ndiName: 'HOST (Camera)', bandwidth: 10, stream: 'audio_video' }, NDI));
  assert.equal(spec.elements.src.factory, 'ndisrc');
  assert.equal(spec.elements.demux.factory, 'ndisrcdemux');
  assert.deepEqual(spec.elements.src.props, { 'ndi-name': 'HOST (Camera)', bandwidth: 10, timeout: NDI_TIMEOUT_MS, 'connect-timeout': NDI_CONNECT_TIMEOUT_MS });
  assert.equal(spec.elements.vout.props['producer-name'], 'in=cam=v');
  assert.equal(spec.elements.aout.props['producer-name'], 'in=cam=a');
  assert.deepEqual(spec.links, [
    ['src', 'demux'],
    ['demux.video', 'vconv'],
    ['vconv', 'vcaps'],
    ['vcaps', 'vout'],
    ['demux.audio', 'aconv'],
    ['aconv', 'ares'],
    ['ares', 'aout'],
  ]);
  // An address is the alternative to a name; bandwidth defaults to the element's highest.
  const byUrl = one(inputGraph('cam2', { kind: 'ndi', url: '127.0.0.1:5961' }, NDI));
  assert.deepEqual(byUrl.elements.src.props, { 'url-address': '127.0.0.1:5961', bandwidth: 100, timeout: NDI_TIMEOUT_MS, 'connect-timeout': NDI_CONNECT_TIMEOUT_MS });
  // Video-only omits the audio branch; audio-only omits the video branch.
  const video = one(inputGraph('cam3', { kind: 'ndi', ndiName: 'Cam', stream: 'video' }, NDI));
  assert.ok(!('aout' in video.elements) && !('aconv' in video.elements));
  assert.deepEqual(video.links, [['src', 'demux'], ['demux.video', 'vconv'], ['vconv', 'vcaps'], ['vcaps', 'vout']]);
  const audio = one(inputGraph('cam4', { kind: 'ndi', ndiName: 'Cam', stream: 'audio' }, NDI));
  assert.deepEqual(factories(audio), { src: 'ndisrc', demux: 'ndisrcdemux', aconv: 'audioconvert', ares: 'audioresample', aout: 'intersink' });
  assert.deepEqual(audio.links, [['src', 'demux'], ['demux.audio', 'aconv'], ['aconv', 'ares'], ['ares', 'aout']]);
  // The record refuses what the element would not: no name/address, a bandwidth out of range, an unknown stream.
  throwsCode(() => inputGraph('x', { kind: 'ndi' }, NDI), 'invalid');
  throwsCode(() => inputGraph('x', { kind: 'ndi', ndiName: 'Cam', bandwidth: 101 }, NDI), 'invalid');
  throwsCode(() => inputGraph('x', { kind: 'ndi', ndiName: 'Cam', bandwidth: -11 }, NDI), 'invalid');
  throwsCode(() => inputGraph('x', { kind: 'ndi', ndiName: 'Cam', stream: 'combined' }, NDI), 'invalid');
});

test('ndi input without the runtime is unavailable (ndi-runtime), never a crash', () => {
  runtimeOf(() => inputGraph('cam', { kind: 'ndi', ndiName: 'Cam' }, MAC), 'unavailable', 'ndi-runtime');
  runtimeOf(() => inputGraph('cam', { kind: 'ndi', ndiName: 'Cam' }, { ...NDI, elements: { ...NDI.elements, ndisrcdemux: false } }), 'unavailable', 'ndi-runtime');
});

test('ndi output: raw video and F32LE audio into ndisinkcombiner → ndisink, no encoder; video/audio-only skip the combiner', () => {
  const spec = one(outputGraph('main', 'pgm', { ...OUT, kind: 'ndi', ndiName: 'Studio Program', stream: 'audio_video' }, NDI), { mediaSinks: ['comb.video', 'comb.audio'] });
  assert.deepEqual(factories(spec), { sink: 'ndisink', vsrc: 'intersrc', vconv: 'videoconvert', asrc: 'intersrc', aconv: 'audioconvert', ares: 'audioresample', acaps: 'capsfilter', comb: 'ndisinkcombiner' });
  assert.deepEqual(spec.elements.sink.props, { 'ndi-name': 'Studio Program', async: false });
  assert.equal(spec.elements.vsrc.props['producer-name'], 'ch=main=v');
  assert.equal(spec.elements.asrc.props['producer-name'], 'ch=main=a');
  assert.equal(spec.elements.acaps.props.caps, 'audio/x-raw,format=F32LE,layout=interleaved');
  assert.deepEqual(spec.links, [
    ['vsrc', 'vconv'],
    ['asrc', 'aconv'],
    ['aconv', 'ares'],
    ['ares', 'acaps'],
    ['vconv', 'comb.video'],
    ['acaps', 'comb.audio'],
    ['comb', 'sink'],
  ]);
  // No H.264/AAC encoder and no muxer: NDI carries the raw media.
  const raw = new Set(['intersrc', 'videoconvert', 'audioconvert', 'audioresample', 'capsfilter', 'ndisinkcombiner', 'ndisink']);
  for (const e of Object.values(spec.elements)) assert.ok(raw.has(e.factory), `${e.factory} is an encoder?`);
  // Video-only: videoconvert directly into ndisink. Audio-only: F32LE directly into ndisink.
  const video = one(outputGraph('main', 'pgm', { ...OUT, kind: 'ndi', ndiName: 'Video', stream: 'video' }, NDI));
  assert.deepEqual(factories(video), { sink: 'ndisink', vsrc: 'intersrc', vconv: 'videoconvert' });
  assert.deepEqual(video.links, [['vsrc', 'vconv'], ['vconv', 'sink']]);
  const audio = one(outputGraph('main', 'pgm', { ...OUT, kind: 'ndi', ndiName: 'Audio', stream: 'audio' }, NDI));
  assert.deepEqual(factories(audio), { sink: 'ndisink', asrc: 'intersrc', aconv: 'audioconvert', ares: 'audioresample', acaps: 'capsfilter' });
  assert.deepEqual(audio.links, [['asrc', 'aconv'], ['aconv', 'ares'], ['ares', 'acaps'], ['acaps', 'sink']]);
  // A range reads the sub-mix for video; the channel audio is unchanged.
  const range = one(outputGraph('main', 'pgm', { ...OUT, kind: 'ndi', ndiName: 'Range', layers: [0, 10] }, NDI), { mediaSinks: ['comb.video', 'comb.audio'] });
  assert.equal(range.elements.vsrc.props['producer-name'], 'sub=main=0=10=v');
  assert.equal(range.elements.asrc.props['producer-name'], 'ch=main=a');
  // The published name is required; the input-only bandwidth never reaches the sink.
  throwsCode(() => outputGraph('main', 'pgm', { ...OUT, kind: 'ndi' }, NDI), 'invalid');
  runtimeOf(() => outputGraph('main', 'pgm', { ...OUT, kind: 'ndi', ndiName: 'x', bandwidth: 101 }, NDI), 'invalid', undefined);
});

test('ndi output without the runtime is unavailable (ndi-runtime)', () => {
  runtimeOf(() => outputGraph('main', 'pgm', { ...OUT, kind: 'ndi', ndiName: 'x' }, MAC), 'unavailable', 'ndi-runtime');
  runtimeOf(() => outputGraph('main', 'pgm', { ...OUT, kind: 'ndi', ndiName: 'x', stream: 'audio' }, { ...NDI, elements: { ...NDI.elements, ndisink: false } }), 'unavailable', 'ndi-runtime');
  // An audio-only NDI output does not need the combiner.
  assert.equal(outputGraph('main', 'pgm', { ...OUT, kind: 'ndi', ndiName: 'x', stream: 'video' }, { ...NDI, elements: { ...NDI.elements, ndisinkcombiner: false } })[0].value.elements.sink.factory, 'ndisink');
});

// ── DeckLink (STROM.md ST11) ──

test('decklink input: the video source is always created; audio on the same device; audio-only drains video', () => {
  const spec = one(inputGraph('sdi', { kind: 'decklink', deviceNumber: 1, decklinkMode: '1080i50', connection: 'sdi', videoFormat: '10bit-yuv', stream: 'audio_video', audioChannels: 8 }, DECKLINK));
  assert.deepEqual(spec.elements.src.props, { 'device-number': 1, mode: '1080i50', connection: 'sdi', 'video-format': '10bit-yuv' });
  assert.deepEqual(spec.elements.asrc.props, { 'device-number': 1, connection: 'embedded', channels: '8' }, 'SDI audio is embedded');
  assert.deepEqual(spec.links, [
    ['src', 'vconv'],
    ['vconv', 'vcaps'],
    ['vcaps', 'vout'],
    ['asrc', 'aconv'],
    ['aconv', 'ares'],
    ['ares', 'aout'],
  ]);
  // Audio-only: the plugin needs the video source on the device, so it is still created and drained.
  const audio = one(inputGraph('sdi2', { kind: 'decklink', stream: 'audio', audioChannels: 2 }, DECKLINK));
  assert.deepEqual(factories(audio), { src: 'decklinkvideosrc', drain: 'fakesink', asrc: 'decklinkaudiosrc', aconv: 'audioconvert', ares: 'audioresample', aout: 'intersink' });
  assert.deepEqual(audio.elements.drain.props, { sync: false, async: false, silent: true });
  assert.deepEqual(audio.links, [['src', 'drain'], ['asrc', 'aconv'], ['aconv', 'ares'], ['ares', 'aout']]);
  // Video-only: no audio source at all.
  const video = one(inputGraph('sdi3', { kind: 'decklink', stream: 'video' }, DECKLINK));
  assert.ok(!('asrc' in video.elements) && !('drain' in video.elements));
  // The record's fields are the plugin's own enums/ranges.
  for (const bad of [{ deviceNumber: -1 }, { deviceNumber: 1.5 }, { decklinkMode: '1080p27' }, { videoFormat: '12bit' }, { connection: 'usb' }, { audioChannels: 4 }, { stream: 'combined' }]) {
    throwsCode(() => inputGraph('x', { kind: 'decklink', ...bad }, DECKLINK), 'invalid');
  }
});

test('decklink input without the plugin or the audio factory is unavailable (decklink-runtime)', () => {
  runtimeOf(() => inputGraph('sdi', { kind: 'decklink' }, MAC), 'unavailable', 'decklink-runtime');
  runtimeOf(() => inputGraph('sdi', { kind: 'decklink', stream: 'audio' }, { ...DECKLINK, elements: { ...DECKLINK.elements, decklinkaudiosrc: false } }), 'unavailable', 'decklink-runtime');
  // A device monitor that sees sources but no DeckLink card makes the record unavailable before a pipeline.
  const cameras = [{ id: 'cam', name: 'Camera', class: 'Video/Source', element: 'avfvideosrc', props: {} }];
  runtimeOf(() => inputGraph('sdi', { kind: 'decklink' }, DECKLINK, cameras), 'unavailable', 'decklink-runtime');
  const cards = [...cameras, { id: 'bmd0', name: 'DeckLink', class: 'Video/Source', element: 'decklinkvideosrc', props: { 'device-number': 1 } }];
  assert.equal(inputGraph('sdi', { kind: 'decklink', deviceNumber: 1 }, DECKLINK, cards)[0].value.elements.src.props['device-number'], 1);
  runtimeOf(() => inputGraph('sdi', { kind: 'decklink', deviceNumber: 2 }, DECKLINK, cards), 'unavailable', 'decklink-runtime');
});

test('decklink output: raw video into decklinkvideosink with keyer, audio into decklinkaudiosink; audio-only gets black fill', () => {
  const spec = one(outputGraph('main', 'sdi', { ...OUT, kind: 'decklink', deviceNumber: 2, decklinkMode: '1080p50', videoFormat: '8bit-yuv', audioChannels: 8, keyer: 'internal', genlock: true }, DECKLINK));
  const range = one(outputGraph('main', 'sdi', { ...OUT, kind: 'decklink', layers: [0, 10] }, DECKLINK));
  assert.equal(range.elements.vsrc.props['producer-name'], 'sub=main=0=10=v');
  assert.equal(range.elements.asrc.props['producer-name'], 'ch=main=a');
  assert.deepEqual(factories(spec), { vsrc: 'intersrc', vconv: 'videoconvert', vcaps: 'capsfilter', sink: 'decklinkvideosink', asrc: 'intersrc', aconv: 'audioconvert', ares: 'audioresample', acaps: 'capsfilter', asink: 'decklinkaudiosink' });
  assert.equal(spec.elements.vsrc.props['producer-name'], 'ch=main=v');
  assert.equal(spec.elements.vcaps.props.caps, 'video/x-raw,format=UYVY,framerate=50/1,interlace-mode=progressive');
  assert.deepEqual(spec.elements.sink.props, { 'device-number': 2, mode: '1080p50', 'video-format': '8bit-yuv', 'keyer-mode': 'internal' });
  assert.equal(spec.elements.acaps.props.caps, 'audio/x-raw,format=S16LE,layout=interleaved,rate=48000,channels=8');
  assert.deepEqual(spec.elements.asink.props, { 'device-number': 2, async: false });
  assert.deepEqual(spec.links, [
    ['vsrc', 'vconv'],
    ['vconv', 'vcaps'],
    ['vcaps', 'sink'],
    ['asrc', 'aconv'],
    ['aconv', 'ares'],
    ['ares', 'acaps'],
    ['acaps', 'asink'],
  ]);
  // The stock sink has no genlock property: `genlock` is accepted and never set.
  assert.ok(!('genlock' in spec.elements.sink.props));
  // An output without a mode runs the sink's 1080p25 default (Strom's output default), not `auto`.
  const plain = one(outputGraph('main', 'sdi', { ...OUT, kind: 'decklink' }, DECKLINK));
  assert.deepEqual(plain.elements.sink.props, { 'device-number': 0, mode: '1080p25', 'video-format': 'auto' });
  assert.equal(plain.elements.vcaps.props.caps, 'video/x-raw,framerate=25/1,interlace-mode=progressive');
  const raw = new Set(['intersrc', 'videoconvert', 'capsfilter', 'decklinkvideosink', 'audioconvert', 'audioresample', 'decklinkaudiosink']);
  for (const e of Object.values(spec.elements)) assert.ok(raw.has(e.factory), `${e.factory} is an encoder?`);
  // Audio-only: a live black source drives the videosink in the filler mode so the pipeline reaches PLAYING.
  const audio = one(outputGraph('main', 'sdi', { ...OUT, kind: 'decklink', stream: 'audio', audioChannels: 2 }, DECKLINK));
  assert.deepEqual(audio.elements.src.props, { pattern: 'black', 'is-live': true });
  assert.equal(audio.elements.caps.props.caps, 'video/x-raw,format=UYVY,width=1920,height=1080,framerate=25/1,interlace-mode=progressive');
  assert.deepEqual(audio.elements.sink.props, { 'device-number': 0, mode: '1080p25', 'video-format': '8bit-yuv' });
  assert.deepEqual(audio.elements.asink.props, { 'device-number': 0, async: false });
  assert.deepEqual(audio.links.slice(0, 2), [['src', 'caps'], ['caps', 'sink']]);
  // The fields are the plugin's enums; an invalid keyer is refused too.
  for (const bad of [{ decklinkMode: 'nope' }, { audioChannels: 6 }, { keyer: 'hardware' }, { genlock: 'yes' }]) {
    throwsCode(() => outputGraph('main', 'sdi', { ...OUT, kind: 'decklink', ...bad }, DECKLINK), 'invalid');
  }
});

test('decklink output without the plugin is unavailable (decklink-runtime)', () => {
  runtimeOf(() => outputGraph('main', 'sdi', { ...OUT, kind: 'decklink' }, MAC), 'unavailable', 'decklink-runtime');
  runtimeOf(() => outputGraph('main', 'sdi', { ...OUT, kind: 'decklink', stream: 'audio' }, { ...DECKLINK, elements: { ...DECKLINK.elements, decklinkaudiosink: false } }), 'unavailable', 'decklink-runtime');
  const cameras = [{ id: 'cam', name: 'Camera', class: 'Video/Source', element: 'avfvideosrc', props: {} }];
  runtimeOf(() => outputGraph('main', 'sdi', { ...OUT, kind: 'decklink' }, DECKLINK, { devices: cameras }), 'unavailable', 'decklink-runtime');
  const cards = [...cameras, { id: 'bmd0', name: 'DeckLink', class: 'Video/Source', element: 'decklinkvideosrc', props: { 'device-number': 0 } }];
  assert.equal(outputGraph('main', 'sdi', { ...OUT, kind: 'decklink' }, DECKLINK, { devices: cards })[0].value.elements.sink.props['device-number'], 0);
});

test('screen output: raw video into an appsink with the engine display, local audio, and the window fields (T53)', () => {
  const screen = (over = {}, status = MAC) => one(outputGraph('main', 'pgm', { ...OUT, kind: 'screen', ...over }, status));
  const full = screen();
  assert.deepEqual(factories(full), { vsrc: 'intersrc', vconv: 'videoconvert', vcaps: 'capsfilter', sink: 'appsink', asrc: 'intersrc', aconv: 'audioconvert', ares: 'audioresample', asink: 'autoaudiosink' });
  assert.equal(full.elements.vsrc.props['producer-name'], 'ch=main=v');
  assert.equal(full.elements.asrc.props['producer-name'], 'ch=main=a');
  assert.deepEqual(full.elements.vcaps.props, { caps: 'video/x-raw,format=RGBA' });
  assert.deepEqual(full.elements.sink, {
    factory: 'appsink',
    props: { sync: true, 'max-buffers': 1, drop: true, 'enable-last-sample': false },
    display: { mode: 'fullscreen', display: 0, title: 'Out' },
  });
  assert.deepEqual(full.links, [
    ['vsrc', 'vconv'],
    ['vconv', 'vcaps'],
    ['vcaps', 'sink'],
    ['asrc', 'aconv'],
    ['aconv', 'ares'],
    ['ares', 'asink'],
  ]);
  // A window on the third display, and no encoder after all: a screen output writes the picture to a window.
  const windowed = screen({ fullscreen: false, display: 2, width: 1024, height: 576, name: 'Program monitor' });
  assert.deepEqual(windowed.elements.sink.display, { mode: 'window', display: 2, title: 'Program monitor', width: 1024, height: 576 });
  assert.ok(!Object.values(full.elements).some((e) => /enc$|parse$|mux/.test(e.factory)), 'no encoder or mux');
  // A stream mode drops a branch; an audio-only output opens no window.
  assert.deepEqual(factories(screen({ stream: 'video' })), { vsrc: 'intersrc', vconv: 'videoconvert', vcaps: 'capsfilter', sink: 'appsink' });
  assert.deepEqual(factories(screen({ stream: 'audio' })), { asrc: 'intersrc', aconv: 'audioconvert', ares: 'audioresample', asink: 'autoaudiosink' });
  // The layers range uses the sub-mix for video and the channel's full audio, like every other output.
  assert.equal(screen({ layers: [0, 10] }).elements.vsrc.props['producer-name'], 'sub=main=0=10=v');
  assert.throws(() => screen({ display: -1 }), (err) => err instanceof GraphError && err.code === 'invalid');
  assert.throws(() => screen({ display: 1.5 }), (err) => err instanceof GraphError && err.code === 'invalid');
  assert.throws(() => screen({ fullscreen: 'yes' }), (err) => err instanceof GraphError && err.code === 'invalid');
  assert.throws(() => screen({ width: 8 }), (err) => err instanceof GraphError && err.code === 'invalid');
  assert.throws(() => screen({ height: 8000 }), (err) => err instanceof GraphError && err.code === 'invalid');
  assert.throws(() => screen({ stream: 'both' }), (err) => err instanceof GraphError && err.code === 'invalid');
});

test('screen output without a window server or the core elements is unavailable (screen-runtime)', () => {
  runtimeOf(() => outputGraph('main', 'pgm', { ...OUT, kind: 'screen' }, { ...MAC, display: { available: false } }), 'unavailable', 'screen-runtime');
  runtimeOf(() => outputGraph('main', 'pgm', { ...OUT, kind: 'screen' }, { ...MAC, display: undefined }), 'unavailable', 'screen-runtime');
  runtimeOf(() => outputGraph('main', 'pgm', { ...OUT, kind: 'screen' }, { ...MAC, elements: { ...MAC.elements, appsink: false } }), 'unavailable', 'screen-runtime');
  runtimeOf(() => outputGraph('main', 'pgm', { ...OUT, kind: 'screen' }, { ...MAC, elements: { ...MAC.elements, autoaudiosink: false } }), 'unavailable', 'screen-runtime');
  // The same unavailable status is what the record's status and event carry.
  assert.equal(outputRecordProblem({ ...OUT, kind: 'screen' }), null);
  assert.match(outputRecordProblem({ ...OUT, kind: 'screen', display: -1 }), /display/);
  assert.match(outputRecordProblem({ ...OUT, kind: 'screen', fullscreen: 'yes' }), /fullscreen/);
  assert.match(outputRecordProblem({ ...OUT, kind: 'screen', width: 4 }), /width/);
});

test('record validation: NDI and DeckLink fields are refused at the write, not only at graph build', () => {
  const input = (over) => ({ name: 'In', order: 0, kind: 'ndi', audio: { gain: 0, delay: 0 }, ...over });
  const output = (over) => ({ name: 'Out', video: { bitrate: 6000, keyint: 50 }, audio: { bitrate: 128 }, ...over });
  assert.equal(inputRecordProblem(input({ ndiName: 'HOST (Camera)' })), null);
  assert.equal(inputRecordProblem(input({ url: '127.0.0.1:5961', stream: 'audio' })), null);
  assert.match(inputRecordProblem(input({})), /ndiName.*url/);
  assert.match(inputRecordProblem(input({ ndiName: 'x', bandwidth: 200 })), /bandwidth/);
  assert.match(inputRecordProblem(input({ ndiName: 'x', stream: 'both' })), /stream/);
  assert.equal(inputRecordProblem({ ...input({}), kind: 'decklink', decklinkMode: '1080p25' }), null);
  assert.match(inputRecordProblem({ ...input({}), kind: 'decklink', deviceNumber: -1 }), /deviceNumber/);
  assert.match(inputRecordProblem({ ...input({}), kind: 'decklink', decklinkMode: '1080p27' }), /mode/);
  assert.equal(outputRecordProblem(output({ kind: 'ndi', ndiName: 'PGM' })), null);
  assert.match(outputRecordProblem(output({ kind: 'ndi' })), /ndiName/);
  assert.match(outputRecordProblem(output({ kind: 'ndi', ndiName: 'PGM', stream: 'both' })), /stream/);
  assert.equal(outputRecordProblem(output({ kind: 'decklink' })), null);
  assert.match(outputRecordProblem(output({ kind: 'decklink', videoFormat: '12bit' })), /videoFormat/);
  assert.match(outputRecordProblem(output({ kind: 'decklink', connection: 'usb' })), /connection/);
  assert.match(outputRecordProblem(output({ kind: 'decklink', audioChannels: 4 })), /audioChannels/);
  assert.match(outputRecordProblem(output({ kind: 'decklink', keyer: 'hardware' })), /keyer/);
  assert.match(outputRecordProblem(output({ kind: 'decklink', genlock: 'yes' })), /genlock/);
});

test('decklink mode mapping: the full GstDecklinkModes set, its frame rates and interlace', () => {
  assert.equal(DECKLINK_MODES.length, 84);
  assert.equal(decklinkFramerate('1080p25'), '25/1');
  assert.equal(decklinkFramerate('1080p2997'), '30000/1001');
  assert.equal(decklinkFramerate('1080i50'), '25/1', '50 fields is 25 frames');
  assert.equal(decklinkFramerate('1080i5994'), '30000/1001');
  assert.equal(decklinkFramerate('720p60'), '60/1');
  assert.equal(decklinkFramerate('2160p5994'), '60000/1001');
  assert.equal(decklinkFramerate('ntsc'), '30000/1001');
  assert.equal(decklinkFramerate('pal'), '25/1');
  assert.equal(decklinkFramerate('ntsc-p'), '60000/1001');
  assert.equal(decklinkFramerate('auto'), null);
  assert.equal(decklinkInterlace('1080i50'), 'interleaved');
  assert.equal(decklinkInterlace('1080p25'), 'progressive');
  assert.equal(decklinkInterlace('ntsc'), 'interleaved');
  assert.equal(decklinkInterlace('ntsc-p'), 'progressive');
  assert.equal(decklinkInterlace('auto'), null);
});

// ── producers ──

test('media producer: uridecodebin3 on a file URI under the files root into ly=… intersinks', () => {
  const list = producerGraph('main', 10, 'b', { type: 'media', file: 'ograf/media/clip a.mp4' }, MAC, { filesDir: '/srv/studio/files' });
  assert.equal(list[0].key, 'gst.graph.playout=ly=main=10=b');
  const spec = one(list);
  assert.deepEqual(factories(spec), { dec: 'uridecodebin3', vconv: 'videoconvert', vcaps: 'capsfilter', vout: 'intersink', aconv: 'audioconvert', ares: 'audioresample', aout: 'intersink' });
  assert.equal(spec.elements.dec.props.uri, 'file:///srv/studio/files/ograf/media/clip%20a.mp4');
  assert.equal(spec.elements.vout.props['producer-name'], 'ly=main=10=b=v');
  assert.equal(spec.elements.aout.props['producer-name'], 'ly=main=10=b=a');
  assert.deepEqual(spec.links, [
    ['dec.video', 'vconv'],
    ['vconv', 'vcaps'],
    ['vcaps', 'vout'],
    ['dec.audio', 'aconv'],
    ['aconv', 'ares'],
    ['ares', 'aout'],
  ]);
  assert.equal(spec.mount, undefined);
  assert.ok(!list.some((e) => e.key.endsWith('.transport')), 'the transport key is T22’s');
});

test('file URIs: /files/ URLs, Windows roots, and no way out of the files folder', () => {
  assert.equal(fileUri('/srv/files/', '/files/ograf/media/a%20b.mp4'), 'file:///srv/files/ograf/media/a%20b.mp4');
  assert.equal(fileUri('C:\\Studio\\files', 'ograf/media/x.mov'), 'file:///C:/Studio/files/ograf/media/x.mov');
  assert.equal(fileUri('/srv/files', 'a#b?.mp4'), 'file:///srv/files/a%23b%3F.mp4');
  for (const bad of ['../etc/passwd', 'a/../../b', '/etc/passwd', 'C:/x', '', 'a//b']) throwsCode(() => fileUri('/srv/files', bad), 'invalid-file');
  throwsCode(() => fileUri(undefined, 'a.mp4'), 'no-files-dir');
  throwsCode(() => producerGraph('main', 1, 'a', { type: 'media', file: 'a.mp4' }, MAC, {}), 'no-files-dir');
});

test('transport producer: like media, with the file of its live record', () => {
  const live = { file: '/files/ograf/media/intro.mp4', paused: false, position: 0, startedAt: 1, speed: 1, loop: false, start: 0, end: 0 };
  const spec = one(producerGraph('main', 3, 'a', { type: 'transport', live: 'media.main.live' }, MAC, { filesDir: '/srv/files', live }));
  assert.equal(spec.elements.dec.factory, 'uridecodebin3');
  assert.equal(spec.elements.dec.props.uri, 'file:///srv/files/ograf/media/intro.mp4');
  assert.equal(spec.elements.vout.props['producer-name'], 'ly=main=3=a=v');
  assert.deepEqual(producerGraph('main', 3, 'a', { type: 'transport', live: 'media.main.live' }, MAC, { filesDir: '/srv/files', live: { file: null } }), []);
  assert.deepEqual(producerGraph('main', 3, 'a', { type: 'transport', live: 'media.main.live' }, MAC, { filesDir: '/srv/files' }), []);
});

test('page producer: wpesrc on Linux, cefsrc + cefdemux on macOS and Windows, BGRA caps', () => {
  const page = { type: 'page', url: '/ext/ograf/renderer.html?renderer=main&bg=transparent', width: 1280, height: 720, frameRate: 25 };
  const wpe = one(producerGraph('main', 20, 'a', page, LINUX, { httpUrl: 'http://127.0.0.1:8090' }));
  assert.deepEqual(factories(wpe), { src: 'wpesrc', caps: 'capsfilter', out: 'intersink' });
  assert.deepEqual(wpe.elements.src.props, { location: 'http://127.0.0.1:8090/ext/ograf/renderer.html?renderer=main&bg=transparent', 'draw-background': false });
  assert.equal(wpe.elements.caps.props.caps, 'video/x-raw,format=BGRA,width=1280,height=720,framerate=25/1,pixel-aspect-ratio=1/1');
  assert.equal(wpe.elements.out.props['producer-name'], 'ly=main=20=a=v');
  assert.deepEqual(wpe.links, [
    ['src.video', 'caps'],
    ['caps', 'out'],
  ]);
  for (const status of [MAC, WINDOWS]) {
    const cef = one(producerGraph('main', 20, 'b', { type: 'page', url: 'https://example.com/gfx.html' }, status, { channel: { width: 1920, height: 1080, frameRate: 59.94 } }));
    assert.deepEqual(factories(cef), { src: 'cefsrc', caps: 'capsfilter', demux: 'cefdemux', out: 'intersink' });
    assert.deepEqual(cef.elements.src.props, { url: 'https://example.com/gfx.html' });
    assert.equal(cef.elements.caps.props.caps, 'video/x-raw,format=BGRA,width=1920,height=1080,framerate=60000/1001,pixel-aspect-ratio=1/1', 'the channel format when the page names none');
    assert.deepEqual(cef.links, [
      ['src', 'caps'],
      ['caps', 'demux'],
      ['demux.video', 'out'],
    ]);
  }
  throwsCode(() => producerGraph('main', 20, 'a', page, { ...LINUX, browser: null }, { httpUrl: 'http://h' }), 'no-browser');
  throwsCode(() => producerGraph('main', 20, 'a', page, LINUX, {}), 'no-http-url');
  assert.equal(pageUrl('http://x/y', undefined), 'http://x/y');
});

test('page input: a browser page as a shared input, with its channel size and a silent audio branch', () => {
  const record = { kind: 'page', pageUrl: '/ext/ograf/renderer.html?renderer=main', width: 1280, height: 720, frameRate: 25 };
  const wpe = one(inputGraph('gfx', record, LINUX, [], { httpUrl: 'http://127.0.0.1:8090' }));
  assert.deepEqual(factories(wpe), { src: 'wpesrc', caps: 'capsfilter', out: 'intersink', silence: 'audiotestsrc', aconv: 'audioconvert', ares: 'audioresample', aout: 'intersink' });
  assert.deepEqual(wpe.elements.src.props, { location: 'http://127.0.0.1:8090/ext/ograf/renderer.html?renderer=main', 'draw-background': false });
  assert.equal(wpe.elements.caps.props.caps, 'video/x-raw,format=BGRA,width=1280,height=720,framerate=25/1,pixel-aspect-ratio=1/1');
  assert.equal(wpe.elements.out.props['producer-name'], 'in=gfx=v');
  assert.deepEqual(wpe.elements.silence.props, { wave: 'silence', 'is-live': true });
  assert.equal(wpe.elements.aout.props['producer-name'], 'in=gfx=a');
  const cef = one(inputGraph('gfx', record, MAC, [], { httpUrl: 'http://127.0.0.1:8090' }));
  assert.deepEqual(factories(cef), { src: 'cefsrc', caps: 'capsfilter', demux: 'cefdemux', out: 'intersink', silence: 'audiotestsrc', aconv: 'audioconvert', ares: 'audioresample', aout: 'intersink' });
  assert.deepEqual(cef.links.slice(0, 3), [['src', 'caps'], ['caps', 'demux'], ['demux.video', 'out']]);
  assert.equal(cef.elements.out.props['producer-name'], 'in=gfx=v');
  assert.equal(cef.elements.aout.props['producer-name'], 'in=gfx=a');
  throwsCode(() => inputGraph('gfx', { ...record, pageUrl: '' }, MAC, [], { httpUrl: 'http://h' }), 'invalid');
  throwsCode(() => inputGraph('gfx', record, MAC, [], {}), 'no-http-url');
  throwsCode(() => inputGraph('gfx', record, { ...MAC, browser: null }, [], { httpUrl: 'http://h' }), 'no-browser');
});

test('a media producer without audio builds a video-only graph (a silent clip never prerolls with an audio branch)', () => {
  const silent = one(producerGraph('main', 10, 'a', { type: 'media', file: 'media/silent.mp4' }, MAC, { filesDir: '/studio/files', hasAudio: false }));
  assert.deepEqual(factories(silent), { dec: 'uridecodebin3', vconv: 'videoconvert', vcaps: 'capsfilter', vout: 'intersink' });
  assert.deepEqual(silent.links, [['dec.video', 'vconv'], ['vconv', 'vcaps'], ['vcaps', 'vout']]);
  const withAudio = one(producerGraph('main', 10, 'a', { type: 'media', file: 'media/tone.mp4' }, MAC, { filesDir: '/studio/files', hasAudio: true }));
  assert.deepEqual(Object.keys(withAudio.elements), ['dec', 'vconv', 'vcaps', 'vout', 'aconv', 'ares', 'aout']);
});

test('color, input, route and no producer have no graph of their own', () => {
  for (const p of [null, undefined, { type: 'color', color: '#ff0000' }, { type: 'input', input: 'cam' }, { type: 'route', channel: 'aux' }]) {
    assert.deepEqual(producerGraph('main', 1, 'a', p, MAC, { filesDir: '/f' }), []);
  }
  throwsCode(() => producerGraph('main', 1, 'c', { type: 'media', file: 'a.mp4' }, MAC, { filesDir: '/f' }), 'invalid');
});

// ── route sources and sub-mixes (T32) ──

/** The intersrc producer of a layer side's picture in a channel graph, or undefined. */
function routeSource(producer, opts = {}) {
  const list = channelGraph('main', CHANNEL, [{ layer: 10, sides: { a: producer } }], MAC, opts);
  return one(list).elements.src_10_a?.props['producer-name'];
}

test('route sources: a channel, a layer’s front side, and a range’s sub-mix; background wins; layer and layers intersect', () => {
  assert.equal(routeSource({ type: 'route', channel: 'aux' }), 'ch=aux=v');
  assert.equal(routeSource({ type: 'route', channel: 'aux', background: true }), 'ch=aux=v');
  assert.equal(routeSource({ type: 'route', channel: 'aux', layer: 2 }), 'ly=aux=2=a=v', 'an unknown front side defaults to a');
  assert.equal(routeSource({ type: 'route', channel: 'aux', layer: 2 }, { routeSide: (c, n) => (c === 'aux' && n === 2 ? 'b' : 'a') }), 'ly=aux=2=b=v');
  assert.equal(routeSource({ type: 'route', channel: 'aux', layers: [2, 4] }), 'sub=aux=2=4=v');
  assert.equal(routeSource({ type: 'route', channel: 'aux', layers: [2, 4], layer: 3 }), 'sub=aux=3=3=v', 'the intersection is the range');
  assert.equal(routeSource({ type: 'route', channel: 'aux', layers: [2, 4], layer: 9 }), undefined, 'an empty intersection shows nothing');
  assert.equal(routeSource({ type: 'route', channel: 'aux', layer: 2, background: true }), 'ch=aux=v', 'background reads the whole channel');
  assert.equal(routeSource({ type: 'route', channel: 'aux', layers: [2, 4], background: true }), 'ch=aux=v');
});

test('route cycles: the channel output, its own layer and a range that contains it are GraphErrors; a range that excludes it is not', () => {
  throwsCode(() => channelGraph('main', CHANNEL, [{ layer: 10, sides: { a: { type: 'route', channel: 'main' } } }], MAC), 'cycle');
  throwsCode(() => channelGraph('main', CHANNEL, [{ layer: 10, sides: { a: { type: 'route', channel: 'main', layer: 10 } } }], MAC), 'cycle');
  throwsCode(() => channelGraph('main', CHANNEL, [{ layer: 10, sides: { a: { type: 'route', channel: 'main', layers: [2, 10] } } }], MAC), 'cycle');
  throwsCode(() => producerGraph('main', 10, 'a', { type: 'route', channel: 'main' }, MAC), 'cycle');
  assert.equal(routeSource({ type: 'route', channel: 'main', layers: [2, 3] }), 'sub=main=2=3=v', 'a range that excludes the routing layer reads layer graphs, not ch=main');
  assert.equal(routeSource({ type: 'route', channel: 'main', layer: 2 }), 'ly=main=2=a=v');
});

test('sub-mix: a glvideomixer of the layers in range, background only when min ≤ 0, video only', () => {
  const layerColor = { layer: 1, sides: { a: { type: 'color', color: '#ff0000' } }, front: 'a', state: { transform: { x: 0.1 } }, times: { transform: 1000 } };
  const layerMedia = { layer: 2, sides: { a: null, b: { type: 'media', file: 'a.mp4' } }, front: 'b', state: { on: false }, times: { on: 2000 } };
  const hdmi = subGraph('aux', CHANNEL, [layerColor, layerMedia], MAC, { min: 0, max: 3 });
  assert.equal(hdmi[0].key, 'gst.graph.playout=sub=aux=0=3');
  const spec = one(hdmi);
  assert.deepEqual(factories(spec), {
    mix: 'glvideomixer',
    vcaps: 'capsfilter',
    vout: 'intersink',
    src_bg: 'videotestsrc',
    caps_bg: 'capsfilter',
    q_bg: 'queue',
    src_1_a: 'videotestsrc',
    caps_1_a: 'capsfilter',
    q_1_a: 'queue',
    src_2_a: 'intersrc',
    q_2_a: 'queue',
  });
  assert.equal(spec.elements.vout.props['producer-name'], 'sub=aux=0=3=v');
  assert.equal(spec.elements.src_2_a.props['producer-name'], 'ly=aux=2=b=v', 'the routed layer’s front side');
  assert.deepEqual(spec.elements.mix.props, { background: 'transparent', 'force-live': true });
  assert.ok(!Object.values(spec.elements).some((e) => e.factory === 'audiomixer' || e.factory === 'audiotestsrc' || e.factory === 'intersink' && e.props['producer-name'].endsWith('=a')), 'video only');
  assert.deepEqual(spec.links, [
    ['mix', 'vcaps'],
    ['vcaps', 'vout'],
    ['src_bg', 'caps_bg'],
    ['caps_bg', 'q_bg'],
    ['q_bg', 'mix.sink_0'],
    ['src_1_a', 'caps_1_a'],
    ['caps_1_a', 'q_1_a'],
    ['q_1_a', 'mix.sink_2'],
    ['src_2_a', 'q_2_a'],
    ['q_2_a', 'mix.sink_4'],
  ]);
  const groups = Object.fromEntries(hdmi.slice(1).map((g) => [g.key, g.value]));
  assert.deepEqual(groups['gst.graph.playout=sub=aux=0=3.prop.mix.sink_2.identity'].values, { layer: 1, side: 'a' });
  assert.equal(groups['gst.graph.playout=sub=aux=0=3.prop.mix.sink_2.transform'].values.x, 0.1, 'the layer transform is reproduced');
  assert.equal(groups['gst.graph.playout=sub=aux=0=3.prop.mix.sink_4.visibility'].values.visibility, 0, 'an off layer stays off');
  assert.equal(groups['gst.graph.playout=sub=aux=0=3.prop.mix.sink_2.transition'], undefined, 'no transition group in a sub-mix');

  const noBg = subGraph('aux', CHANNEL, [layerMedia], MAC, { min: 2, max: 3 });
  assert.equal(noBg[0].value.elements.src_bg, undefined, 'no background above layer 0');
  assert.deepEqual(noBg[0].value.links, [['mix', 'vcaps'], ['vcaps', 'vout'], ['src_2_a', 'q_2_a'], ['q_2_a', 'mix.sink_4']]);
  throwsCode(() => subGraph('aux', CHANNEL, [], MAC, { min: 3, max: 2 }), 'invalid');
  throwsCode(() => subGraph('aux', CHANNEL, [], MAC, { min: -1, max: 2 }), 'invalid');
});

test('output range: the sub-mix is the video, the channel mix stays the audio', () => {
  const spec = one(outputGraph('main', 'clean', { ...OUT, kind: 'srt', url: 'srt://127.0.0.1:9000', mode: 'listener', layers: [0, 10] }, MAC, { platform: 'darwin' }));
  assert.equal(spec.elements.vsrc.props['producer-name'], 'sub=main=0=10=v');
  assert.equal(spec.elements.asrc.props['producer-name'], 'ch=main=a');
  assert.equal(spec.elements.vsrc.factory, 'intersrc');
  const same = one(outputGraph('main', 'clean', { ...OUT, kind: 'rtsp', layers: [5, 5] }, MAC, { platform: 'darwin' }));
  assert.equal(same.elements.vsrc.props['producer-name'], 'sub=main=5=5=v');
  assert.match(outputRecordProblem({ ...OUT, kind: 'srt', url: 'srt://127.0.0.1:9000', layers: [4, 2] }), /layers/);
});

// ── channel ──

const CHANNEL = { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#102030', tally: true };

test('channel graph: layer sides into glvideomixer pads, layer audio into audiomixers, no livesync, colour inside', () => {
  const layers = [
    { layer: 10, sides: { a: { type: 'media', file: 'a.mp4' }, b: { type: 'input', input: 'cam1' } }, front: 'b' },
    { layer: 1, sides: { a: { type: 'color', color: '#ff000080' } } },
    { layer: 20, sides: { a: { type: 'page', url: '/x.html' }, b: null } },
    { layer: 5, sides: { a: { type: 'route', channel: 'aux' } } },
  ];
  const list = channelGraph('main', CHANNEL, layers, MAC);
  assert.equal(list[0].key, 'gst.graph.playout=ch=main');
  const spec = one(list);
  assert.deepEqual(factories(spec), {
    mix: 'glvideomixer',
    vfx: 'glshader',
    vfxdown: 'gldownload',
    vcaps: 'capsfilter',
    q_vout: 'queue',
    vout: 'intersink',
    amix: 'audiomixer',
    acaps: 'capsfilter',
    master: 'volume',
    level: 'level',
    aout: 'intersink',
    src_bg: 'videotestsrc',
    caps_bg: 'capsfilter',
    q_bg: 'queue',
    src_1_a: 'videotestsrc',
    caps_1_a: 'capsfilter',
    q_1_a: 'queue',
    vconv_1_a: 'videoconvert',
    glup_1_a: 'glupload',
    wipe_1_a: 'glshader',
    silence_1: 'audiotestsrc',
    silcaps_1: 'capsfilter',
    amix_1: 'audiomixer',
    lv_1: 'level',
    src_5_a: 'intersrc',
    q_5_a: 'queue',
    vconv_5_a: 'videoconvert',
    glup_5_a: 'glupload',
    wipe_5_a: 'glshader',
    silence_5: 'audiotestsrc',
    silcaps_5: 'capsfilter',
    amix_5: 'audiomixer',
    lv_5: 'level',
    src_10_a: 'intersrc',
    q_10_a: 'queue',
    vconv_10_a: 'videoconvert',
    glup_10_a: 'glupload',
    wipe_10_a: 'glshader',
    asrc_10_a: 'intersrc',
    aconv_10_a: 'audioconvert',
    ares_10_a: 'audioresample',
    acaps_10_a: 'capsfilter',
    vol_10_a: 'volume',
    src_10_b: 'intersrc',
    q_10_b: 'queue',
    vconv_10_b: 'videoconvert',
    glup_10_b: 'glupload',
    wipe_10_b: 'glshader',
    asrc_10_b: 'intersrc',
    aconv_10_b: 'audioconvert',
    ares_10_b: 'audioresample',
    acaps_10_b: 'capsfilter',
    vol_10_b: 'volume',
    amix_10: 'audiomixer',
    lv_10: 'level',
    src_20_a: 'intersrc',
    q_20_a: 'queue',
    vconv_20_a: 'videoconvert',
    glup_20_a: 'glupload',
    wipe_20_a: 'glshader',
    silence_20: 'audiotestsrc',
    silcaps_20: 'capsfilter',
    amix_20: 'audiomixer',
    lv_20: 'level',
  });
  assert.ok(!Object.values(spec.elements).some((e) => e.factory === 'livesync'), 'A2: no livesync');
  // Every source is converted to the channel's format before its volume, and every silent layer before its mixer (T21 as
  // amended): a resampler and a capsfilter per side with sound, and a capsfilter on each layer's silence.
  const AUDIO = 'audio/x-raw,format=F32LE,layout=interleaved,rate=48000,channels=2';
  assert.equal(Object.values(spec.elements).filter((e) => e.factory === 'audioresample').length, 2, 'the two sides of layer 10 with sound');
  for (const sfx of ['10_a', '10_b']) assert.equal(spec.elements[`acaps_${sfx}`].props.caps, AUDIO, sfx);
  for (const n of [1, 5, 20]) assert.equal(spec.elements[`silcaps_${n}`].props.caps, AUDIO, `silence ${n}`);
  assert.deepEqual(spec.elements.mix.props, { background: 'transparent', 'force-live': true });
  assert.equal(spec.elements.vcaps.props.caps, 'video/x-raw,format=RGBA,width=1920,height=1080,framerate=50/1,pixel-aspect-ratio=1/1');
  // ST06: every layer side with a picture has the wipe pass, marked so the engine sets its fragment.
  for (const sfx of ['1_a', '5_a', '10_a', '10_b', '20_a']) assert.deepEqual(spec.elements[`wipe_${sfx}`], { factory: 'glshader', wipe: true }, sfx);
  assert.equal(spec.elements.acaps.props.caps, 'audio/x-raw,format=F32LE,layout=interleaved,rate=48000,channels=2');
  assert.deepEqual(spec.elements.amix.props, { 'force-live': true });
  assert.deepEqual(spec.elements.amix_10.props, { 'force-live': true }, 'each layer mixes its audio in a force-live audiomixer');
  assert.deepEqual(spec.elements.master, { factory: 'volume' }, 'the master volume keeps its default until T28');
  assert.deepEqual(spec.elements.level.meter, { subject: 'playout.main.meter', elements: ['lv_1', 'lv_5', 'lv_10', 'lv_20', 'level'] });
  assert.equal(spec.elements.vout.props['producer-name'], 'ch=main=v');
  assert.equal(spec.elements.aout.props['producer-name'], 'ch=main=a');
  assert.deepEqual(spec.elements.src_bg.props, { pattern: 'solid-color', 'foreground-color': 0xff102030, 'is-live': true }, 'the background colour, opaque');
  assert.equal(spec.elements.caps_bg.props.caps, 'video/x-raw,format=BGRA,width=16,height=16,framerate=50/1');
  assert.deepEqual(spec.elements.src_1_a.props, { pattern: 'solid-color', 'foreground-color': 0x80ff0000, 'is-live': true });
  assert.equal(spec.elements.caps_1_a.props.caps, 'video/x-raw,format=BGRA,width=16,height=16,framerate=50/1');
  assert.deepEqual(spec.elements.silence_1.props, { wave: 'silence', 'is-live': true }, 'a colour layer has no audio: silence');
  assert.ok(!('silence_10' in spec.elements), 'a layer with audio has no silent source');
  assert.equal(spec.elements.src_10_a.props['producer-name'], 'ly=main=10=a=v');
  assert.equal(spec.elements.asrc_10_a.props['producer-name'], 'ly=main=10=a=a');
  assert.equal(spec.elements.src_10_b.props['producer-name'], 'in=cam1=v');
  assert.equal(spec.elements.asrc_10_b.props['producer-name'], 'in=cam1=a');
  assert.equal(spec.elements.src_20_a.props['producer-name'], 'ly=main=20=a=v');
  assert.equal(spec.elements.src_5_a.props['producer-name'], 'ch=aux=v', 'a route reads the routed channel’s output');
  assert.deepEqual(spec.elements.vfx, { factory: 'glshader', 'master-fx': true }, 'ST07: the post-mix FX pass');
  assert.deepEqual(spec.links, [
    ['mix', 'vfx'],
    ['vfx', 'vfxdown'],
    ['vfxdown', 'vcaps'],
    ['vcaps', 'q_vout'],
    ['q_vout', 'vout'],
    ['src_bg', 'caps_bg'],
    ['caps_bg', 'q_bg'],
    ['q_bg', 'mix.sink_0'],
    ['src_1_a', 'caps_1_a'],
    ['caps_1_a', 'q_1_a'],
    ['q_1_a', 'vconv_1_a'],
    ['vconv_1_a', 'glup_1_a'],
    ['glup_1_a', 'wipe_1_a'],
    ['wipe_1_a', `mix.${layerPad(1, 'a')}`],
    ['silence_1', 'silcaps_1'],
    ['silcaps_1', 'amix_1.sink_%u'],
    ['amix_1', 'lv_1'],
    ['lv_1', 'amix.sink_%u'],
    ['src_5_a', 'q_5_a'],
    ['q_5_a', 'vconv_5_a'],
    ['vconv_5_a', 'glup_5_a'],
    ['glup_5_a', 'wipe_5_a'],
    ['wipe_5_a', 'mix.sink_10'],
    ['silence_5', 'silcaps_5'],
    ['silcaps_5', 'amix_5.sink_%u'],
    ['amix_5', 'lv_5'],
    ['lv_5', 'amix.sink_%u'],
    ['src_10_a', 'q_10_a'],
    ['q_10_a', 'vconv_10_a'],
    ['vconv_10_a', 'glup_10_a'],
    ['glup_10_a', 'wipe_10_a'],
    ['wipe_10_a', 'mix.sink_20'],
    ['src_10_b', 'q_10_b'],
    ['q_10_b', 'vconv_10_b'],
    ['vconv_10_b', 'glup_10_b'],
    ['glup_10_b', 'wipe_10_b'],
    ['wipe_10_b', 'mix.sink_21'],
    ['asrc_10_a', 'aconv_10_a'],
    ['aconv_10_a', 'ares_10_a'],
    ['ares_10_a', 'acaps_10_a'],
    ['acaps_10_a', 'vol_10_a'],
    ['vol_10_a', 'amix_10.sink_%u'],
    ['asrc_10_b', 'aconv_10_b'],
    ['aconv_10_b', 'ares_10_b'],
    ['ares_10_b', 'acaps_10_b'],
    ['acaps_10_b', 'vol_10_b'],
    ['vol_10_b', 'amix_10.sink_%u'],
    ['amix_10', 'lv_10'],
    ['lv_10', 'amix.sink_%u'],
    ['src_20_a', 'q_20_a'],
    ['q_20_a', 'vconv_20_a'],
    ['vconv_20_a', 'glup_20_a'],
    ['glup_20_a', 'wipe_20_a'],
    ['wipe_20_a', 'mix.sink_40'],
    ['silence_20', 'silcaps_20'],
    ['silcaps_20', 'amix_20.sink_%u'],
    ['amix_20', 'lv_20'],
    ['lv_20', 'amix.sink_%u'],
    ['amix', 'acaps'],
    ['acaps', 'master'],
    ['master', 'level'],
    ['level', 'aout'],
  ]);
  // The prop groups of the requested mixer pads: the background's zorder and frame, then each layer side's identity.
  // Layer 10 has swapped its sides (front b).
  assert.deepEqual(list.slice(1), [
    { key: 'gst.graph.playout=ch=main.prop.mix.sink_0.identity', value: { values: { layer: 0, side: 'a' } } },
    { key: 'gst.graph.playout=ch=main.prop.mix.sink_0.transform', value: { values: { x: 0, y: 0, width: 1, height: 1 } } },
    { key: 'gst.graph.playout=ch=main.prop.mix.sink_2.identity', value: { values: { layer: 1, side: 'a' } } },
    { key: 'gst.graph.playout=ch=main.prop.mix.sink_10.identity', value: { values: { layer: 5, side: 'a' } } },
    { key: 'gst.graph.playout=ch=main.prop.mix.sink_20.identity', value: { values: { layer: 10, side: 'b' } } },
    { key: 'gst.graph.playout=ch=main.prop.mix.sink_21.identity', value: { values: { layer: 10, side: 'a' } } },
    { key: 'gst.graph.playout=ch=main.prop.mix.sink_40.identity', value: { values: { layer: 20, side: 'a' } } },
  ]);
});

test('channel graph with strom-dsp (ST03/ST04): the master processor chain and the per-side strip', () => {
  const DSP = { ...MAC, elements: { ...MAC.elements, 'stromdsp-gate': true, 'stromdsp-compressor': true, 'stromdsp-equalizer': true, 'stromdsp-broadcastprocessor': true, 'stromdsp-meter': true } };
  const list = channelGraph('main', CHANNEL, [{ layer: 10, sides: { a: { type: 'media', file: 'a.mp4' } }, front: 'b' }], DSP);
  const spec = one(list);
  // The strip runs gate → compressor → EQ → fader on every side with sound.
  assert.equal(spec.elements.gate_10_a.factory, 'stromdsp-gate');
  assert.equal(spec.elements.comp_10_a.factory, 'stromdsp-compressor');
  assert.equal(spec.elements.eq_10_a.factory, 'stromdsp-equalizer');
  assert.deepEqual(
    spec.links.filter(([from, to]) => /^(acaps|gate|comp|eq|vol)_10_a/.test(from) && /^(gate|comp|eq|vol)_10_a/.test(to)),
    [
      ['acaps_10_a', 'gate_10_a'],
      ['gate_10_a', 'comp_10_a'],
      ['comp_10_a', 'eq_10_a'],
      ['eq_10_a', 'vol_10_a'],
    ],
  );
  // The neutral strip is disabled, so adding it changes no sound.
  assert.equal(spec.elements.gate_10_a.props.enabled, false);
  assert.equal(spec.elements.comp_10_a.props.enabled, false);
  assert.equal(spec.elements.eq_10_a.props.enabled, false);
  assert.equal(spec.elements.eq_10_a.props['num-bands'], 4);
  // The master chain: volume → broadcast processor → loudness meter → level (the 25 Hz frame) → audioconvert → out.
  assert.equal(spec.elements.mfx.factory, 'stromdsp-broadcastprocessor');
  assert.equal(spec.elements.mfx.props['latency-mode'], 'standard');
  assert.equal(spec.elements.mfx.props['num-bands'], 4);
  assert.equal(spec.elements.mfx.props['meter-interval'], 0);
  assert.equal(spec.elements.mmeter.factory, 'stromdsp-meter');
  const at = (from) => spec.links.find(([a]) => a === from)?.[1];
  assert.equal(at('master'), 'mfx');
  assert.equal(at('mfx'), 'mmeter');
  assert.equal(at('mmeter'), 'level');
  assert.equal(at('level'), 'mconv');
  assert.equal(at('mconv'), 'aout');
  assert.deepEqual(spec.elements.level.meter, { subject: 'playout.main.meter', elements: ['lv_10', 'level'] });
  // Without the DSP factories the chain is the pre-ST01 one.
  const plain = one(channelGraph('main', CHANNEL, [{ layer: 10, sides: { a: { type: 'media', file: 'a.mp4' } }, front: 'b' }], MAC));
  assert.equal(plain.elements.gate_10_a, undefined);
  assert.equal(plain.elements.mfx, undefined);
});

test('an empty channel still has its mixers, background, caps, meter and intersinks', () => {
  const list = channelGraph('aux', { width: 1280, height: 720, frameRate: 29.97, sampleRate: 44100, audioChannels: 8, background: '#00000000' }, [], LINUX);
  assert.equal(list.length, 3, 'the graph, and the two prop groups of the background pad');
  const spec = one(list);
  assert.deepEqual(Object.keys(spec.elements).sort(), ['acaps', 'amix', 'aout', 'caps_bg', 'level', 'master', 'mix', 'q_bg', 'q_vout', 'src_bg', 'vcaps', 'vfx', 'vfxdown', 'vout']);
  assert.deepEqual(spec.elements.mix.props, { background: 'transparent', 'force-live': true });
  assert.equal(spec.elements.src_bg.props['foreground-color'], 0, 'a transparent background is alpha 0');
  assert.deepEqual(spec.elements.level.meter, { subject: 'playout.aux.meter', elements: ['level'] }, 'the master meter alone');
  assert.match(spec.elements.vcaps.props.caps, /width=1280,height=720,framerate=30000\/1001/);
  assert.match(spec.elements.acaps.props.caps, /rate=44100,channels=8/);
  assert.deepEqual(spec.links.slice(-4), [['amix', 'acaps'], ['acaps', 'master'], ['master', 'level'], ['level', 'aout']]);
  throwsCode(() => channelGraph('aux', CHANNEL, [{ layer: 2, sides: {} }, { layer: 2, sides: {} }], LINUX), 'invalid');
  throwsCode(() => channelGraph('aux', null, [], LINUX), 'invalid');
});

test('the background is a solid colour at zorder 0; only its colour changes with the record', () => {
  const build = (background) => channelGraph('main', { ...CHANNEL, background }, [{ layer: 1, sides: { a: { type: 'media', file: 'a.mp4' } } }], LINUX);
  const black = one(build('#000000'));
  const red = one(build('#ff0000'));
  assert.deepEqual(factories(red), factories(black), 'the same elements');
  assert.deepEqual(red.links, black.links, 'the same links');
  assert.equal(black.elements.src_bg.props['foreground-color'], 0xff000000);
  assert.equal(red.elements.src_bg.props['foreground-color'], 0xffff0000);
  assert.deepEqual(red.links.slice(5, 8), [['src_bg', 'caps_bg'], ['caps_bg', 'q_bg'], ['q_bg', 'mix.sink_0']], 'the first input of the mixer, on layer 0’s pad');
  assert.deepEqual(build('#ff0000').slice(1, 3).map((g) => g.key), [
    'gst.graph.playout=ch=main.prop.mix.sink_0.identity',
    'gst.graph.playout=ch=main.prop.mix.sink_0.transform',
  ]);
});

test('the meter frame: one level per layer in ascending order, then the master; silence where a layer has no audio', () => {
  const media = { type: 'media', file: 'a.mp4' };
  const meterOf = (layers) => one(channelGraph('main', CHANNEL, layers, LINUX)).elements.level.meter.elements;
  // The frame depends on the set of layers: not on their producers, nor on the order they are given in.
  const first = [{ layer: 20, sides: { a: media } }, { layer: 3, sides: { a: { type: 'page', url: '/x.html' } } }, { layer: 7, sides: {} }];
  const second = [{ layer: 7, sides: { a: { type: 'color', color: '#ffffff' } } }, { layer: 3, sides: {} }, { layer: 20, sides: { a: { type: 'route', channel: 'aux' } } }];
  assert.deepEqual(meterOf(first), ['lv_3', 'lv_7', 'lv_20', 'level']);
  assert.deepEqual(meterOf(second), ['lv_3', 'lv_7', 'lv_20', 'level']);
  assert.deepEqual(meterOf([]), ['level'], 'an empty channel has the master meter only');
  const spec = one(channelGraph('main', CHANNEL, first, LINUX));
  assert.deepEqual(spec.elements.silence_3.props, { wave: 'silence', 'is-live': true }, 'a page has no audio');
  assert.equal(spec.elements.silence_7.factory, 'audiotestsrc', 'a layer with no producer is silent');
  assert.ok(!('silence_20' in spec.elements), 'a media layer has its own audio');
  assert.deepEqual(spec.links.filter(([, to]) => to === 'amix.sink_%u'), [
    ['lv_3', 'amix.sink_%u'],
    ['lv_7', 'amix.sink_%u'],
    ['lv_20', 'amix.sink_%u'],
  ], 'each layer feeds the channel audiomixer once, in layer order');
});

test('the channel mixer is glvideomixer (A11): graphs.js names no layermixer element, source or citation', () => {
  assert.ok(!/layermixer/i.test(SOURCE));
});

test('audio: every source and every silent layer reaches the channel format (rate, channels) before its volume or mixer', () => {
  const channel = { ...CHANNEL, sampleRate: 44100, audioChannels: 8 };
  const layers = [
    { layer: 2, sides: { a: { type: 'transport', live: 'media.main.live' }, b: { type: 'input', input: 'cam1' } } },
    { layer: 4, sides: { a: { type: 'color', color: '#000000' } } },
  ];
  const spec = one(channelGraph('main', channel, layers, LINUX));
  const format = 'audio/x-raw,format=F32LE,layout=interleaved,rate=44100,channels=8';
  assert.equal(spec.elements.acaps.props.caps, format, 'the mix');
  for (const sfx of ['2_a', '2_b']) {
    assert.equal(spec.elements[`ares_${sfx}`].factory, 'audioresample', sfx);
    assert.equal(spec.elements[`acaps_${sfx}`].props.caps, format, sfx);
  }
  assert.deepEqual(spec.elements.silcaps_4, { factory: 'capsfilter', props: { caps: format } }, 'silence');
  assert.ok(spec.links.some(([from, to]) => from === 'silcaps_4' && to === 'amix_4.sink_%u'));
  assert.ok(spec.links.some(([from, to]) => from === 'acaps_2_b' && to === 'vol_2_b'));
});

// ── outputs ──

const OUT = { name: 'Out', video: { bitrate: 6000, keyint: 50 }, audio: { bitrate: 128 } };
const ENCODE_ELEMENTS = { vsrc: 'intersrc', vconv: 'videoconvert', venc: 'vtenc_h264_hw', vparse: 'h264parse', asrc: 'intersrc', aconv: 'audioconvert', ares: 'audioresample', acaps: 'capsfilter', aenc: 'avenc_aac', aparse: 'aacparse' };
const ENCODE_LINKS = [
  ['vsrc', 'vconv'],
  ['vconv', 'venc'],
  ['venc', 'vparse'],
  ['asrc', 'aconv'],
  ['aconv', 'ares'],
  ['ares', 'acaps'],
  ['acaps', 'aenc'],
  ['aenc', 'aparse'],
];

test('srt output: encoder → h264parse → mpegtsmux → srtsink with mode, latency and passphrase', () => {
  const list = outputGraph('main', 'pgm', { ...OUT, kind: 'srt', url: 'srt://0.0.0.0:9000', mode: 'listener', latency: 200, passphrase: 'secret-secret' }, MAC, { platform: 'darwin' });
  assert.equal(list[0].key, 'gst.graph.playout=out=main=pgm');
  const spec = one(list);
  assert.deepEqual(factories(spec), { ...ENCODE_ELEMENTS, mux: 'mpegtsmux', sink: 'srtsink' });
  assert.equal(spec.elements.vsrc.props['producer-name'], 'ch=main=v');
  assert.equal(spec.elements.asrc.props['producer-name'], 'ch=main=a');
  assert.deepEqual(spec.elements.venc.props, { realtime: true, 'allow-frame-reordering': false, 'max-keyframe-interval': 50, bitrate: 6000 });
  assert.deepEqual(spec.elements.aenc.props, { bitrate: 128000 });
  assert.deepEqual(spec.elements.vparse.props, { 'config-interval': -1 });
  assert.deepEqual(spec.elements.mux.props, { alignment: 7 });
  assert.deepEqual(spec.elements.sink.props, { uri: 'srt://0.0.0.0:9000?mode=listener&latency=200&passphrase=secret-secret', 'wait-for-connection': false });
  assert.deepEqual(spec.links, [...ENCODE_LINKS, ['vparse', 'mux.sink_%d'], ['aparse', 'mux.sink_%d'], ['mux', 'sink']]);
  const caller = one(outputGraph('main', 'pgm', { ...OUT, kind: 'srt', url: 'srt://10.0.0.9:9000' }, MAC, { platform: 'darwin' }));
  // A caller keeps the element's defaults (mode caller, latency 125, wait-for-connection true) and gets a leaky
  // queue of its own; the graph links the mux through it.
  assert.deepEqual(caller.elements.sink.props, { uri: 'srt://10.0.0.9:9000' });
  assert.deepEqual(caller.elements.qsink.props, { leaky: 'downstream', 'max-size-buffers': 0, 'max-size-bytes': 0, 'max-size-time': 3_000_000_000 });
  assert.deepEqual(caller.links, [...ENCODE_LINKS, ['vparse', 'mux.sink_%d'], ['aparse', 'mux.sink_%d'], ['mux', 'qsink'], ['qsink', 'sink']]);
  throwsCode(() => outputGraph('main', 'pgm', { ...OUT, kind: 'srt', url: 'udp://x' }, MAC), 'invalid');
});

test('srt output options (ST12): mode, latency, passphrase, pbkeylen, auto-reconnect, wait-for-connection and the queue', () => {
  const at = (spec) => spec.links.filter(([from]) => from === 'mux' || from === 'qsink');
  const listener = one(outputGraph('main', 'pgm', { ...OUT, kind: 'srt', url: 'srt://0.0.0.0:9000', mode: 'listener', latency: 400, passphrase: '0123456789', pbkeylen: 32, autoReconnect: false }, MAC, { platform: 'darwin' }));
  assert.deepEqual(listener.elements.sink.props, { uri: 'srt://0.0.0.0:9000?mode=listener&latency=400&passphrase=0123456789&pbkeylen=32', 'auto-reconnect': false, 'wait-for-connection': false });
  assert.equal(listener.elements.qsink, undefined, 'a listener has no queue: it never waits for its caller');
  assert.deepEqual(at(listener), [['mux', 'sink']]);
  // A listener asked to wait blocks on purpose, so it keeps the element default (true).
  const waiting = one(outputGraph('main', 'pgm', { ...OUT, kind: 'srt', url: 'srt://0.0.0.0:9000?mode=listener', waitForConnection: true }, MAC, { platform: 'darwin' }));
  assert.deepEqual(waiting.elements.sink.props, { uri: 'srt://0.0.0.0:9000?mode=listener' });
  assert.equal(waiting.elements.qsink, undefined);
  // A rendezvous dials out: it gets the queue, like a caller.
  const rendezvous = one(outputGraph('main', 'pgm', { ...OUT, kind: 'srt', url: 'srt://10.0.0.9:9000', mode: 'rendezvous' }, MAC, { platform: 'darwin' }));
  assert.deepEqual(rendezvous.elements.sink.props, { uri: 'srt://10.0.0.9:9000?mode=rendezvous' });
  assert.deepEqual(at(rendezvous), [['mux', 'qsink'], ['qsink', 'sink']]);
  // The queue's time bound follows the output's latency (2500 + 2000 ms) with a 3 s floor.
  const slow = one(outputGraph('main', 'pgm', { ...OUT, kind: 'srt', url: 'srt://10.0.0.9:9000', latency: 2500 }, MAC, { platform: 'darwin' }));
  assert.equal(slow.elements.sink.props.uri, 'srt://10.0.0.9:9000?latency=2500');
  assert.equal(slow.elements.qsink.props['max-size-time'], 4_500_000_000);
  assert.equal(srtQueueTime(SRT_DEFAULT_LATENCY), 3_000_000_000);
  assert.equal(srtQueueTime(250), 3_000_000_000, 'the 3 s floor');
  assert.equal(srtQueueTime(1001), 3_001_000_000);
  // Explicit defaults are left out of the URI.
  const plain = one(outputGraph('main', 'pgm', { ...OUT, kind: 'srt', url: 'srt://10.0.0.9:9000', mode: 'caller', latency: 125 }, MAC, { platform: 'darwin' }));
  assert.deepEqual(plain.elements.sink.props, { uri: 'srt://10.0.0.9:9000' });
});

test('srt URI validation (ST12): unknown or valueless keys, bad values and a missing host or port are GraphErrors', () => {
  const out = (over) => outputGraph('main', 'pgm', { ...OUT, kind: 'srt', ...over }, MAC, { platform: 'darwin' });
  for (const url of [
    'srt://host:9000?latency',
    'srt://host:9000?latency=',
    'srt://host:9000?latency=fast',
    'srt://host:9000?mode=caller&pbkeylen',
    'srt://host:9000?lat%65ncy',
    'srt://host:9000?passhprase=0123456789',
    'srt://host:9000?pbkeylen=20',
    'srt://host:9000?mode=serve',
    'srt://host:9000?passphrase=short',
    'srt://host:9000?mss=lots',
    'srt://host:9000?tlpktdrop=maybe',
    'srt://host',
    'srt://host:0',
    'srt://host:70000',
    'srt://host:abc',
    'srt://host:9000/path',
    'srt://user@host:9000',
    'srt://::1:9000',
    'udp://host:9000',
  ]) {
    throwsCode(() => out({ url }), 'invalid');
  }
  // The empty host is only for a listener, the mode that binds every interface.
  throwsCode(() => out({ url: 'srt://:9000' }), 'invalid');
  assert.equal(one(out({ url: 'srt://:9000?mode=listener' })).elements.sink.props.uri, 'srt://:9000?mode=listener');
  // The record's fields win over the URI; both are validated.
  for (const over of [{ latency: -1 }, { latency: '200' }, { passphrase: 'short' }, { pbkeylen: 20 }, { mode: 'push' }, { autoReconnect: 'yes' }, { waitForConnection: 1 }]) {
    throwsCode(() => out({ url: 'srt://host:9000', ...over }), 'invalid');
  }
  // The four connection options are normalized into the URI — the element parses it after its properties, so
  // the URI is what agrees with the record; libsrt's socket options and the stream id stay in it too.
  const fromUri = one(out({ url: 'srt://host:9000?mode=rendezvous&latency=500&passphrase=uripassphrase&pbkeylen=16&streamid=%23!%3A%3Ar%3Dlive&mss=-1&maxbw=1000000' }));
  assert.deepEqual(fromUri.elements.sink.props, { uri: 'srt://host:9000?streamid=%23!%3A%3Ar%3Dlive&mss=-1&maxbw=1000000&mode=rendezvous&latency=500&passphrase=uripassphrase&pbkeylen=16' });
  const recordWins = one(out({ url: 'srt://host:9000?mode=listener&latency=999&passphrase=uripassphrase', mode: 'caller', latency: 200, passphrase: 'recordpass1' }));
  assert.deepEqual(recordWins.elements.sink.props, { uri: 'srt://host:9000?latency=200&passphrase=recordpass1' });
  // An IPv6 address goes in brackets.
  const v6 = one(out({ url: 'srt://[::1]:9000', mode: 'listener' }));
  assert.equal(v6.elements.sink.props.uri, 'srt://[::1]:9000?mode=listener');
  assert.deepEqual(parseSrtUri('srt://10.0.0.5:9000?mode=caller&latency=200'), { host: '10.0.0.5', port: 9000, query: new Map([['mode', 'caller'], ['latency', '200']]) });
  // outputRecordProblem is the same check without an engine or encoders, for the write-time refusal.
  assert.equal(outputRecordProblem({ ...OUT, kind: 'srt', url: 'srt://host:9000', mode: 'listener' }), null);
  assert.match(outputRecordProblem({ ...OUT, kind: 'srt', url: 'srt://host:9000?latency' }), /no value/);
  assert.match(outputRecordProblem({ ...OUT, kind: 'rtmp', url: 'rtmp:///live' }), /no host/);
  assert.equal(outputRecordProblem({ ...OUT, kind: 'rtsp', mode: 'serve' }), null);
  // The URI is checked before the encoder choice, so an engine without an encoder still reports the URI.
  throwsCode(() => outputGraph('main', 'pgm', { ...OUT, kind: 'srt', url: 'srt://host:9000?latency' }, { elements: {} }), 'invalid');
});

test('rtmp output validation: the scheme and host are checked; a stream key is appended', () => {
  const rtmp = (over) => outputGraph('main', 'yt', { ...OUT, kind: 'rtmp', ...over }, MAC, { platform: 'darwin' });
  for (const url of ['rtmp:///live', 'rtmp:// host/live', 'rtmp://user@/live', 'rtmp://', 'https://host/app']) throwsCode(() => rtmp({ url }), 'invalid');
  throwsCode(() => rtmp({ url: 'rtmp://host/app', key: 'a b' }), 'invalid');
  assert.equal(one(rtmp({ url: 'rtmp://host/app', key: 'k' }), { mediaSinks: ['mux.video', 'mux.audio'] }).elements.sink.props.location, 'rtmp://host/app/k');
  assert.equal(one(rtmp({ url: 'rtmps://host/app' }), { mediaSinks: ['mux.video', 'mux.audio'] }).elements.sink.props.location, 'rtmps://host/app');
});

test('rtmp output: flvmux streamable → rtmp2sink at <url>/<key>', () => {
  const spec = one(outputGraph('main', 'yt', { ...OUT, kind: 'rtmp', url: 'rtmp://a.rtmp.youtube.com/live2/', key: 'abcd-1234' }, MAC, { platform: 'darwin' }), { mediaSinks: ['mux.video', 'mux.audio'] });
  assert.deepEqual(factories(spec), { ...ENCODE_ELEMENTS, mux: 'flvmux', sink: 'rtmp2sink' });
  assert.deepEqual(spec.elements.mux.props, { streamable: true });
  assert.deepEqual(spec.elements.sink.props, { location: 'rtmp://a.rtmp.youtube.com/live2/abcd-1234', async: false });
  // flvmux's request pads are named 'video' and 'audio' (gst-inspect flvmux), which the endpoint grammar of §2.3
  // reads as sometimes-pad media endpoints: the engine (graph.rs sink_pad) refuses a media endpoint as a sink, so
  // this graph needs the engine to request a pad of that name on the sink side. Reported, not worked around.
  assert.deepEqual(spec.links, [...ENCODE_LINKS, ['vparse', 'mux.video'], ['aparse', 'mux.audio'], ['mux', 'sink']]);
  const noKey = one(outputGraph('main', 'yt', { ...OUT, kind: 'rtmp', url: 'rtmps://live.example/app' }, MAC, { platform: 'darwin' }), { mediaSinks: ['mux.video', 'mux.audio'] });
  assert.equal(noKey.elements.sink.props.location, 'rtmps://live.example/app');
});

test('rtsp serve output: a mount /<c>/<o> ending in pay0 and pay1', () => {
  const spec = one(outputGraph('main', 'pgm', { ...OUT, kind: 'rtsp', mode: 'serve' }, MAC, { platform: 'darwin' }));
  assert.equal(spec.mount, '/main/pgm');
  assert.deepEqual(factories(spec), { ...ENCODE_ELEMENTS, pay0: 'rtph264pay', pay1: 'rtpmp4gpay' });
  assert.deepEqual(spec.elements.pay0.props, { 'config-interval': -1, pt: 96 });
  assert.deepEqual(spec.elements.pay1.props, { pt: 97 });
  assert.deepEqual(spec.links, [...ENCODE_LINKS, ['vparse', 'pay0'], ['aparse', 'pay1']]);
  assert.equal(one(outputGraph('main', 'pgm', { ...OUT, kind: 'rtsp' }, MAC, { platform: 'darwin' })).mount, '/main/pgm', 'serve is the default mode');
});

test('rtsp push output: rtspclientsink location', () => {
  const spec = one(outputGraph('main', 'push', { ...OUT, kind: 'rtsp', mode: 'push', url: 'rtsp://media.local:8554/pgm', latency: 100 }, MAC, { platform: 'darwin' }));
  assert.equal(spec.mount, undefined);
  assert.deepEqual(factories(spec), { ...ENCODE_ELEMENTS, sink: 'rtspclientsink' });
  assert.deepEqual(spec.elements.sink.props, { location: 'rtsp://media.local:8554/pgm', latency: 100 });
  assert.deepEqual(spec.links, [...ENCODE_LINKS, ['vparse', 'sink.sink_%u'], ['aparse', 'sink.sink_%u']]);
  throwsCode(() => outputGraph('main', 'push', { ...OUT, kind: 'rtsp', mode: 'push' }, MAC), 'invalid');
  throwsCode(() => outputGraph('main', 'push', { ...OUT, kind: 'rtsp', mode: 'listener' }, MAC), 'invalid');
});

test('outputs that come later, and no encoder, are GraphErrors', () => {
  throwsCode(() => outputGraph('main', 'o', { ...OUT, kind: 'record' }, MAC), 'unsupported');
  throwsCode(() => outputGraph('main', 'o', { ...OUT, kind: 'srt', url: 'srt://x:1', layers: [10, 0] }, MAC), 'invalid');
  throwsCode(() => outputGraph('main', 'o', { ...OUT, kind: 'srt', url: 'srt://x:1', layers: [0] }, MAC), 'invalid');
  throwsCode(() => outputGraph('main', 'o', { ...OUT, kind: 'srt', url: 'srt://x:1' }, { elements: { avenc_aac: true } }), 'no-encoder');
  throwsCode(() => outputGraph('main', 'o', { ...OUT, kind: 'srt', url: 'srt://x:1' }, { elements: { x264enc: true } }), 'no-encoder');
});

// ── encoders ──

test('encoder choice per platform, and software encoders first on a software-only GPU', () => {
  assert.equal(chooseEncoder('h264', MAC, 'darwin').factory, 'vtenc_h264_hw');
  assert.equal(chooseEncoder('h264', MAC).factory, 'vtenc_h264_hw', 'metal → darwin');
  assert.equal(chooseEncoder('h264', { ...MAC, gpu: { backend: 'metal', software: true } }, 'darwin').factory, 'x264enc');
  assert.equal(chooseEncoder('h264', { elements: { vtenc_h264_hw: false, x264enc: true } }, 'darwin').factory, 'x264enc');

  assert.equal(chooseEncoder('h264', WINDOWS, 'win32').factory, 'nvh264enc');
  assert.equal(chooseEncoder('h264', { elements: { qsvh264enc: true, mfh264enc: true } }, 'win32').factory, 'qsvh264enc');
  assert.equal(chooseEncoder('h264', { elements: { mfh264enc: true, x264enc: true } }, 'win32').factory, 'mfh264enc');
  assert.equal(chooseEncoder('h264', { ...WINDOWS, gpu: { backend: 'dx12', adapter: 'Microsoft Basic Render Driver', software: true } }, 'win32').factory, 'x264enc');
  assert.equal(chooseEncoder('h264', { elements: { vtenc_h264_hw: true } }, 'win32'), null, 'not on another platform');

  assert.equal(chooseEncoder('h264', LINUX, 'linux').factory, 'vah264enc');
  assert.equal(chooseEncoder('h264', { ...LINUX, elements: { ...LINUX.elements, nvh264enc: true } }, 'linux').factory, 'nvh264enc');
  assert.equal(chooseEncoder('h264', { ...LINUX, gpu: { backend: 'vulkan', adapter: 'llvmpipe', software: true } }, 'linux').factory, 'x264enc');
  assert.equal(chooseEncoder('h264', { gpu: { software: true }, elements: { vah264enc: true, openh264enc: true } }, 'linux').factory, 'openh264enc');
  assert.equal(chooseEncoder('h264', { gpu: { software: true }, elements: { vah264enc: true } }, 'linux').factory, 'vah264enc', 'hardware when no software encoder is installed');
  assert.equal(chooseEncoder('h264', { encoders: { video: ['x264enc'] } }, 'linux').factory, 'x264enc', 'encoders.video counts too');

  assert.equal(chooseEncoder('aac', MAC).factory, 'avenc_aac');
  assert.equal(chooseEncoder('aac', { elements: { fdkaacenc: true, voaacenc: true } }).factory, 'fdkaacenc');
  assert.equal(chooseEncoder('aac', LINUX).factory, 'voaacenc');
  assert.equal(chooseEncoder('opus', MAC).factory, 'opusenc');
  assert.equal(chooseEncoder('aac', {}), null);
  assert.equal(platformOf({ gpu: { backend: 'dx12' } }), 'win32');
  assert.equal(platformOf({ gpu: { backend: 'vulkan' } }), 'linux');
  assert.equal(platformOf({ gpu: null }), 'linux');
});

test('encoder property mappings: kbps and bps, keyframe interval in frames', () => {
  const venc = (status, platform) => one(outputGraph('main', 'o', { ...OUT, kind: 'srt', url: 'srt://x:1', video: { bitrate: 4500, keyint: 25 }, audio: { bitrate: 96 } }, status, { platform })).elements;
  assert.deepEqual(venc({ elements: { x264enc: true, avenc_aac: true } }, 'linux').venc, { factory: 'x264enc', props: { tune: 'zerolatency', 'speed-preset': 'veryfast', bframes: 0, bitrate: 4500, 'key-int-max': 25 } });
  assert.deepEqual(venc({ elements: { openh264enc: true, avenc_aac: true } }, 'linux').venc, { factory: 'openh264enc', props: { 'rate-control': 'bitrate', 'usage-type': 'camera', bitrate: 4500000, 'gop-size': 25 } });
  assert.deepEqual(venc({ elements: { nvh264enc: true, avenc_aac: true } }, 'win32').venc, { factory: 'nvh264enc', props: { bframes: 0, 'rc-mode': 'cbr', tune: 'ultra-low-latency', zerolatency: true, bitrate: 4500, 'gop-size': 25 } });
  assert.deepEqual(venc({ elements: { qsvh264enc: true, avenc_aac: true } }, 'win32').venc, { factory: 'qsvh264enc', props: { 'b-frames': 0, 'rate-control': 'cbr', bitrate: 4500, 'gop-size': 25 } });
  assert.deepEqual(venc({ elements: { mfh264enc: true, avenc_aac: true } }, 'win32').venc, { factory: 'mfh264enc', props: { bframes: 0, 'rc-mode': 'cbr', 'low-latency': true, bitrate: 4500, 'gop-size': 25 } });
  assert.deepEqual(venc({ elements: { vah264enc: true, avenc_aac: true } }, 'linux').venc, { factory: 'vah264enc', props: { 'b-frames': 0, 'rate-control': 'cbr', bitrate: 4500, 'key-int-max': 25 } });
  assert.deepEqual(venc({ elements: { vtenc_h264_hw: true, voaacenc: true } }, 'darwin').aenc, { factory: 'voaacenc', props: { bitrate: 96000 } });
  assert.deepEqual(venc({ elements: { vtenc_h264_hw: true, fdkaacenc: true } }, 'darwin').aenc, { factory: 'fdkaacenc', props: { bitrate: 96000 } });
  // Every encoder named in the preference lists has a mapping, and the other way round.
  for (const codec of ['h264', 'aac', 'opus']) {
    const named = new Set(Object.values(ENCODERS.preference[codec]).flat());
    assert.deepEqual([...named].sort(), Object.keys(ENCODERS[codec]).sort(), codec);
  }
});

// ── helpers ──

test('frame rates and colours', () => {
  assert.equal(fraction(50), '50/1');
  assert.equal(fraction(29.97), '30000/1001');
  assert.equal(fraction(59.94), '60000/1001');
  assert.equal(fraction(23.976), '24000/1001');
  assert.equal(fraction(12.5), '25/2');
  throwsCode(() => fraction(0), 'invalid');
  assert.equal(colorArgb('#ff8000'), 0xffff8000);
  assert.equal(colorArgb('#ff800080'), 0x80ff8000);
  throwsCode(() => colorArgb('red'), 'invalid');
});

// ── every graph, and no I/O ──

test('every link endpoint of every graph built here names an element of that graph', () => {
  assert.ok(built.length >= 20, `${built.length} graphs`);
  for (const { key, value, opts } of built) checkSpec(key, value, opts);
});

test('graphs.js does no I/O: its imports are the pure names, audio, layer, route and media helpers, and it touches no fs, process, network or timers', () => {
  const imports = [...SOURCE.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ['./names.js', '../audio.js', '../../../public/media-channel.js', './layers.js', './routes.js']);
  // The code without its comments (which name `process.platform` as what a caller passes); `://` in strings stays.
  const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const pure = [
    code,
    fs.readFileSync(new URL('../ext/playout/server/routes.js', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1'),
  ];
  assert.ok(!/\bimport\s*\(/.test(code), 'no dynamic import');
  for (const text of pure) {
    for (const banned of ['node:', 'require(', 'fetch(', 'process.', 'globalThis', 'Date.now', 'new Date', 'Math.random', 'setTimeout', 'setInterval', 'WebSocket', 'XMLHttpRequest']) {
      assert.ok(!text.includes(banned), `a graph/route builder uses ${banned}`);
    }
  }
});
