/**
 * The playout templates: the pure builders that turn playout records into ProducerSpec,
 * ChannelSpec and ConsumerSpec values, plus the input/output validators the UI and the backend share.
 *
 *   node test/run.mjs ext/playout/test/playout-templates.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CONSUMER_DRAFT, CONSUMER_TEMPLATES, missingFactories, PRODUCER_DRAFT, PRODUCER_TEMPLATES } from '../pipelines.js';
import {
  channelSpec,
  chooseEncoder,
  consumerSpec,
  decklinkFramerate,
  ENCODERS,
  studioFile,
  fraction,
  GraphError,
  inputProducer,
  inputRecordProblem,
  layerProducer,
  NDI_CONNECT_TIMEOUT_MS,
  NDI_TIMEOUT_MS,
  outputRecordProblem,
  pageUrl,
  parseSrtUri,
  platformOf,
  screenInputSettings,
  srtQueueTime,
  SRT_DEFAULT_LATENCY,
} from '../server/templates.js';
import { isListening } from '../stream-address.js';

const OPTS = { filesDir: '/studio/files', httpUrl: 'http://127.0.0.1:8080' };
const MAC = { gpu: { backend: 'metal', adapter: 'Apple M5', software: false }, browser: 'cef', display: { available: true }, elements: { appsink: true, autoaudiosink: true, textrender: true, vtenc_h264_hw: true, x264enc: true, avenc_aac: true, opusenc: true }, encoders: { video: ['x264enc'], audio: ['avenc_aac', 'opusenc'] } };
const CHANNEL = { name: 'Program', width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000' };
const throwsCode = (fn, code) => assert.throws(fn, (err) => err instanceof GraphError && err.code === code, `GraphError ${code}`);

// ── helpers ──

test('fraction writes NTSC rates as N×1000/1001 and integers as N/1', () => {
  assert.equal(fraction(50), '50/1');
  assert.equal(fraction(29.97), '30000/1001');
  assert.equal(fraction(23.976), '24000/1001');
  assert.throws(() => fraction(0), /positive/);
});

test('studioFile names a path under the files folder or a /files URL for the engine, and refuses traversal', () => {
  assert.equal(studioFile('ograf/media/clip a.mp4'), 'studio-file:ograf/media/clip%20a.mp4');
  assert.equal(studioFile('/files/ograf/media/clip%20a.mp4'), 'studio-file:ograf/media/clip%20a.mp4');
  assert.equal(studioFile('ograf/media/a"b;c.mp4'), 'studio-file:ograf/media/a%22b%3Bc.mp4');
  throwsCode(() => studioFile('../secret.mp4'), 'invalid-file');
  throwsCode(() => studioFile('/etc/passwd'), 'invalid-file');
  throwsCode(() => studioFile('ograf/.hidden.mp4'), 'invalid-file');
});

test('pageUrl keeps absolute URLs and resolves a relative one against the hub', () => {
  assert.equal(pageUrl('https://example.com/x', 'http://hub'), 'https://example.com/x');
  assert.equal(pageUrl('/ograf/r/main/output.html', 'http://hub:8080'), 'http://hub:8080/ograf/r/main/output.html');
  throwsCode(() => pageUrl('/x', ''), 'no-http-url');
});

// ── inputs → ProducerSpec ──

test('an srt input is one fallbacksrc producer with the validated connection in its URI', () => {
  const list = inputProducer('cam1', { kind: 'stream', uri: 'srt://:9000', latency: 0.12, passphrase: 'pass word+1', streamid: '#!::r=live' }, MAC, [], OPTS);
  assert.equal(list[0].key, 'gst/producer/in=cam1');
  const spec = list[0].value;
  assert.equal(spec.owner, 'playout');
  assert.equal(spec.id, 'in=cam1');
  assert.equal(spec.has_video, true);
  assert.equal(spec.has_audio, true);
  assert.match(spec.pipeline, /^fallbacksrc /);
  assert.match(spec.pipeline, /uri="srt:\/\/:9000\?mode=listener&latency=120&passphrase=pass%20word%2B1&streamid=%23!%3A%3Ar%3Dlive"/);
  assert.match(spec.pipeline, /timeout=2120000000/);
  assert.match(spec.pipeline, /restart-timeout=2000000000/);
  assert.match(spec.pipeline, new RegExp(`retry-timeout=${Number.MAX_SAFE_INTEGER}`));
  assert.match(spec.pipeline, /restart-on-eos=true/);
});

test('the address of a stream chooses the protocol, the mode and the fields that count', () => {
  const ALL = { ...MAC, elements: { ...MAC.elements, ndisrc: true, ndisrcdemux: true } };
  const graph = (record) => inputProducer('s', { kind: 'stream', ...record }, ALL, [], OPTS)[0].value;
  const srt = (record) => /uri="([^"]*)"/.exec(graph(record).pipeline)[1];
  // This machine's port is listened on, another host is called; what the address or the record says wins, in that order.
  assert.equal(srt({ uri: 'srt://0.0.0.0:9000' }), 'srt://0.0.0.0:9000?mode=listener&latency=200');
  assert.equal(srt({ uri: 'srt://10.0.0.5:9000' }), 'srt://10.0.0.5:9000?mode=caller&latency=200');
  assert.match(srt({ uri: 'srt://10.0.0.5:9000?mode=listener&latency=80' }), /mode=listener&latency=80$/);
  assert.match(srt({ uri: 'srt://10.0.0.5:9000?mode=listener&latency=80', mode: 'rendezvous', latency: 0.3 }), /mode=rendezvous&latency=300$/);
  assert.match(graph({ uri: 'srt://10.0.0.5:9000?latency=80' }).pipeline, /timeout=2080000000/, 'the wait follows the latency in use');
  assert.match(srt({ uri: 'srt://10.0.0.5:9000', mode: 'auto' }), /mode=caller/);
  assert.equal(isListening({ kind: 'stream', uri: 'srt://:9000' }), true);
  for (const uri of ['srt://10.0.0.5:9000', 'udp://0.0.0.0:5000', 'rtsp://0.0.0.0/live']) assert.equal(isListening({ kind: 'stream', uri }), false, uri);
  // Everything else GStreamer opens is opened as it is written, and SRT's fields left in the record stay out of it.
  for (const uri of ['udp://0.0.0.0:5000', 'rtmp://10.0.0.5/live/key', 'https://example.org/live.m3u8']) assert.equal(srt({ uri, mode: 'caller', passphrase: '0123456789' }), uri);
  // NDI goes by the sender's name, or by its network address.
  assert.match(graph({ uri: 'ndi://HOST%20(Camera)' }).pipeline, /^ndisrc ndi-name="HOST \(Camera\)"/);
  assert.match(graph({ uri: 'ndi://192.168.1.20:5961' }).pipeline, /^ndisrc url-address="192\.168\.1\.20:5961"/);
  assert.match(inputRecordProblem({ kind: 'stream', uri: '10.0.0.5:9000' }), /does not say how to connect/);
  assert.match(inputRecordProblem({ kind: 'stream' }), /needs an address/);
  // One branch only, whichever protocol brings it.
  const sound = graph({ uri: 'rtsp://cam/live', stream: 'audio' });
  assert.match(sound.pipeline, /name="?src"? src\. ! application\/x-rtp,media=audio ! decodebin name=da src\. ! application\/x-rtp,media=video ! fakesink sync=false async=false$/);
  assert.equal(sound.has_video, false);
  assert.match(graph({ uri: 'udp://0.0.0.0:5000', stream: 'video' }).pipeline, /enable-audio=false/);
});

test('a media input takes the channel’s live file, freezes a still and keeps an audio file video-less', () => {
  const input = { kind: 'media', channel: 'main' };
  const live = { file: '/files/ograf/media/clip.mp4', itemKind: 'video' };
  const video = inputProducer('playback', input, MAC, [], { ...OPTS, live, hasAudio: true })[0].value;
  assert.equal(video.pipeline, 'uridecodebin3 uri="studio-file:ograf/media/clip.mp4"');
  assert.equal(video.has_video, true);
  assert.equal(video.has_audio, true);
  const image = inputProducer('playback', input, MAC, [], { ...OPTS, live: { file: 'ograf/media/still.png', itemKind: 'image' } })[0].value;
  assert.equal(image.pipeline, 'uridecodebin3 uri="studio-file:ograf/media/still.png" ! imagefreeze is-live=true');
  assert.equal(image.has_audio, false);
  const audio = inputProducer('playback', input, MAC, [], { ...OPTS, live: { file: 'ograf/media/track.mp3', itemKind: 'audio' } })[0].value;
  assert.equal(audio.has_video, false);
  assert.equal(audio.has_audio, true);
  const only = (stream, more) => inputProducer('playback', input, MAC, [], { ...OPTS, live: { ...live, stream }, ...more })[0].value;
  const picture = only('video');
  assert.deepEqual([picture.has_video, picture.has_audio], [true, false]);
  assert.match(picture.pipeline, /src\. ! audio\/x-raw\(ANY\) ! fakesink/, 'something takes the sound');
  assert.equal(only('video', { hasAudio: false }).pipeline, video.pipeline, 'a silent clip has none to take');
  const sound = only('audio');
  assert.deepEqual([sound.has_video, sound.has_audio], [false, true]);
  assert.match(sound.pipeline, /src\. ! video\/x-raw\(ANY\) ! fakesink/);
  const blank = inputProducer('playback', input, MAC, [], { ...OPTS, live: { file: 'ograf/media/still.png', itemKind: 'image', blank: true } })[0].value;
  assert.match(blank.pipeline, /videotestsrc .*pattern="?solid-color"?/);
  assert.equal(blank.has_audio, false);
  assert.deepEqual(inputProducer('playback', input, MAC, [], { ...OPTS, live: { file: null } }), []);
});

test('rtsp uses one rtspsrc and a decodebin per stream; page uses the engine browser', () => {
  const rtsp = inputProducer('cam2', { kind: 'stream', uri: 'rtsp://10.0.0.2/live', latency: 0.2, transport: 'tcp' }, MAC, [], OPTS)[0].value;
  assert.match(rtsp.pipeline, /^rtspsrc location="rtsp:\/\/10\.0\.0\.2\/live" latency=200 protocols="?tcp"? name="?src"?/);
  assert.match(rtsp.pipeline, /src\. ! decodebin name=dv src\. ! decodebin name=da/);
  const page = inputProducer('page', { kind: 'page', pageUrl: '/ograf/r/main/output.html' }, MAC, [], OPTS)[0].value;
  assert.equal(page.pipeline, 'pagesrc url="http://127.0.0.1:8080/ograf/r/main/output.html" width=1920 height=1080 framerate="60/1"');
  assert.equal(page.has_audio, true);
  // An engine that advertises its agent (gst/<node>/status#httpUrl) loads a relative page from it, on its own machine.
  const remote = inputProducer('page', { kind: 'page', pageUrl: '/ograf/r/main/output.html' }, { ...MAC, httpUrl: 'http://127.0.0.1:8100' }, [], OPTS)[0].value;
  assert.match(remote.pipeline, /^pagesrc url="http:\/\/127\.0\.0\.1:8100\/ograf\/r\/main\/output\.html"/);
  const layer = layerProducer('main', 1, 'a', { type: 'page', url: '/x.html' }, { ...MAC, httpUrl: 'http://127.0.0.1:8100' }, OPTS)[0].value;
  assert.match(layer.pipeline, /url="http:\/\/127\.0\.0\.1:8100\/x\.html"/);
  throwsCode(() => inputProducer('page', { kind: 'page', pageUrl: '/x' }, { ...MAC, browser: null }, [], OPTS), 'no-browser');
});

test('a color input is a live solid source with no sound', () => {
  const spec = inputProducer('red', { kind: 'color', color: '#ff0000' }, MAC, [], OPTS)[0].value;
  assert.match(spec.pipeline, /videotestsrc .*foreground-color=4294901760/);
  assert.match(spec.pipeline, /video\/x-raw,format=RGBA,width=320,height=180,framerate=60\/1 ! queue name=out/);
  assert.equal(spec.has_audio, false);
});

test('a text input renders Pango markup through textrender and freezes it as a live transparent frame', () => {
  const spec = inputProducer(
    'title',
    { kind: 'text', text: 'Tom & Jerry\nSecond line', font: 'Sans Bold 72', align: 'center', color: '#ff000080', width: 1280, height: 720, frameRate: 25 },
    MAC,
    [],
    OPTS,
  )[0].value;
  assert.equal(spec.id, 'in=title');
  assert.equal(spec.has_video, true);
  assert.equal(spec.has_audio, false);
  assert.match(spec.pipeline, /^dataurisrc uri="data:text\/plain;charset=utf-8,/);
  assert.match(spec.pipeline, / ! text\/x-raw,format=pango-markup ! textrender font-desc="Sans Bold 72" halignment="?center"? line-alignment="?center"? /);
  assert.match(spec.pipeline, / ! video\/x-raw,format=ARGB,width=1280,height=720,framerate=25\/1 ! imagefreeze is-live=true ! queue name=out$/);
  const uri = /^dataurisrc uri="([^"]+)"/.exec(spec.pipeline)[1];
  assert.equal(
    decodeURIComponent(uri),
    'data:text/plain;charset=utf-8,<span foreground="#ff0000" alpha="50%">Tom &amp; Jerry\nSecond line</span>',
  );
  // An empty text still has one buffer to freeze (a blank card), and the defaults fill the record's gaps.
  const blank = inputProducer('blank', { kind: 'text' }, MAC, [], OPTS)[0].value;
  assert.match(decodeURIComponent(/uri="([^"]+)"/.exec(blank.pipeline)[1]), /<span foreground="#ffffff"> <\/span>/);
  throwsCode(() => inputProducer('bad', { kind: 'text', align: 'middle' }, MAC, [], OPTS), 'invalid');
  // A machine without gst-plugins-base's Pango renderer reports the install instead of failing in the engine.
  assert.throws(
    () => inputProducer('card', { kind: 'text' }, { ...MAC, elements: {} }, [], OPTS),
    (err) => err.code === 'unavailable' && err.runtime === 'text-runtime' && /textrender/.test(err.message),
  );
});

test('a text input record is checked before a graph is built', () => {
  assert.equal(inputRecordProblem({ kind: 'text', text: 'Hi', font: 'Sans 64', align: 'left', color: '#ffffff' }), null);
  assert.match(inputRecordProblem({ kind: 'text', text: 3 }), /"text" as a string/);
  assert.match(inputRecordProblem({ kind: 'text', align: 'middle' }), /alignment/);
  assert.match(inputRecordProblem({ kind: 'text', color: 'red' }), /color/);
});

test('an aes67 input is an audio producer receiving RTP PCM through the jitter buffer, with its channel count', () => {
  const RTP = { ...MAC, elements: { ...MAC.elements, udpsrc: true, rtpjitterbuffer: true, rtpL16depay: true, rtpL24depay: true } };
  const spec = inputProducer('stream1', {
    kind: 'aes67', address: '239.69.1.1', port: 5004, encoding: 'L24', channels: 8, sampleRate: 48000, payload: 96, latency: 0.016, multicastIface: 'en0',
  }, RTP, [], OPTS)[0].value;
  assert.equal(spec.id, 'in=stream1');
  assert.equal(spec.has_video, false);
  assert.equal(spec.has_audio, true);
  assert.equal(spec.audio_channels, 8);
  assert.equal(
    spec.pipeline,
    'udpsrc address="239.69.1.1" port=5004 multicast-iface="en0" caps="application/x-rtp,media=audio,clock-rate=48000,encoding-name=L24,encoding-params=(string)8,channels=8,payload=96" ! rtpjitterbuffer latency=16 mode="slave" drop-on-latency=true ! rtpL24depay',
  );
  const l16 = inputProducer('l16', { kind: 'aes67', address: '0.0.0.0', port: 5006, encoding: 'L16', channels: 2, sampleRate: 44100, payload: 97, latency: 0.005 }, RTP, [], OPTS)[0].value;
  assert.equal(l16.audio_channels, 2);
  assert.match(l16.pipeline, /^udpsrc address="0\.0\.0\.0" port=5006 caps="application\/x-rtp,media=audio,clock-rate=44100,encoding-name=L16,encoding-params=\(string\)2,channels=2,payload=97" ! rtpjitterbuffer latency=5 mode="slave" drop-on-latency=true ! rtpL16depay$/);
  const defaults = inputProducer('defaults', { kind: 'aes67' }, RTP, [], OPTS)[0].value;
  assert.match(defaults.pipeline, /^udpsrc address="239\.69\.1\.1" port=5004 caps="application\/x-rtp,media=audio,clock-rate=48000,encoding-name=L24,encoding-params=\(string\)2,channels=2,payload=96" ! rtpjitterbuffer latency=10 /);
  // A machine without the RTP pieces reports what to install instead of failing in the engine.
  assert.throws(
    () => inputProducer('aes', { kind: 'aes67' }, { ...MAC, elements: {} }, [], OPTS),
    (err) => err.code === 'unavailable' && err.runtime === 'aes67-runtime' && /rtpL24depay/.test(err.message),
  );
  assert.equal(inputRecordProblem({ kind: 'aes67' }), null);
  for (const [bad, why] of [
    [{ address: '239.69.1.999' }, /IPv4/],
    [{ port: 0 }, /port/],
    [{ encoding: 'L32' }, /encoding/],
    [{ channels: 33 }, /channels/],
    [{ sampleRate: 32000 }, /sample rate/],
    [{ payload: 95 }, /payload/],
    [{ latency: -1 }, /latency/],
    [{ multicastIface: 'en0 en1' }, /multicastIface/],
  ]) assert.match(inputRecordProblem({ kind: 'aes67', ...bad }), why, JSON.stringify(bad));
});

test('screen capture inputs follow the engine platform: display, region, window and cursor', () => {
  const status = (platform, elements, more = {}) => ({ ...MAC, platform, elements: { ...MAC.elements, ...elements }, ...more });
  const mac = status('darwin', { avfvideosrc: true }, {
    display: { available: true, screens: [{ index: 0, name: 'Built-in', x: 0, y: 0, width: 1512, height: 982, scale: 2, primary: true, captureIndex: 1 }] },
  });
  const screen = (input, st = mac) => inputProducer('desk', { kind: 'screen', ...input }, st, [], OPTS)[0].value;
  const whole = screen({ display: 0, cursor: false, frameRate: 30 });
  assert.equal(whole.pipeline, 'avfvideosrc capture-screen=true capture-screen-cursor=false device-index=1 ! capsfilter caps="video/x-raw,framerate=30/1"');
  assert.equal(whole.has_video, true);
  assert.equal(whole.has_audio, false);
  assert.match(screen({ display: 0, cursor: true, regionX: 10, regionY: 20, regionWidth: 400, regionHeight: 300 }).pipeline, /screen-crop-x=10 screen-crop-y=20 screen-crop-width=400 screen-crop-height=300/);
  const two = { ...mac, display: { available: true, screens: [{ index: 0, id: 'Desk#A', captureIndex: 1 }, { index: 1, id: 'Wall#B', captureIndex: 0 }] } };
  assert.match(screen({ display: 'Wall#B' }, two).pipeline, /device-index=0 /);
  for (const display of ['Gone#C', 2]) {
    assert.throws(() => screen({ display }, two), (err) => err.code === 'unavailable' && err.runtime === 'monitor' && /is not connected/.test(err.message));
  }
  throwsCode(() => screen({ window: '1' }), 'unsupported');
  assert.throws(
    () => screen({}, { ...mac, elements: { ...MAC.elements, avfvideosrc: false } }),
    (err) => err instanceof GraphError && err.code === 'unavailable' && err.runtime === 'screen-capture-runtime',
  );

  const win = status('win32', { d3d11screencapturesrc: true });
  assert.equal(screen({ display: 1, cursor: true, frameRate: 60 }, win).pipeline, 'd3d11screencapturesrc monitor-index=1 show-cursor=true ! capsfilter caps="video/x-raw,framerate=60/1"');
  assert.match(screen({ display: 0, regionX: 5, regionY: 6, regionWidth: 300, regionHeight: 200 }, win).pipeline, /crop-x=5 crop-y=6 crop-width=300 crop-height=200/);
  assert.equal(screen({ window: '0x1A2B', cursor: false, frameRate: 60 }, win).pipeline, 'd3d11screencapturesrc capture-api="wgc" window-handle=6699 show-cursor=false ! capsfilter caps="video/x-raw,framerate=60/1"');

  const linux = status('linux', { ximagesrc: true });
  assert.equal(screen({ display: 0, cursor: true, frameRate: 60 }, linux).pipeline, 'ximagesrc use-damage=false show-pointer=true ! capsfilter caps="video/x-raw,framerate=60/1"');
  assert.match(screen({ display: 0, regionX: 10, regionY: 20, regionWidth: 300, regionHeight: 200 }, linux).pipeline, /startx=10 starty=20 endx=309 endy=219/);
  assert.match(screen({ window: '1234' }, linux).pipeline, /^ximagesrc use-damage=false show-pointer=true xid=1234 /);
  assert.match(screen({ window: 'Browser window' }, linux).pipeline, /xname="Browser window"/);
  throwsCode(() => screen({ display: 1 }, linux), 'unsupported');
  throwsCode(() => screen({ window: '0x0' }, win), 'invalid');
  throwsCode(() => screen({ window: 'nope' }, win), 'invalid');

  assert.deepEqual(screenInputSettings({ kind: 'screen' }), { display: 0, window: null, cursor: true, frameRate: 60, region: null });
  assert.equal(inputRecordProblem({ kind: 'screen', display: 0, cursor: true, regionX: 0, regionY: 0, regionWidth: 0, regionHeight: 0 }), null);
  assert.match(inputRecordProblem({ kind: 'screen', display: -1 }), /display/);
  assert.match(inputRecordProblem({ kind: 'screen', cursor: 'yes' }), /cursor/);
  assert.match(inputRecordProblem({ kind: 'screen', frameRate: 0 }), /frameRate/);
  assert.match(inputRecordProblem({ kind: 'screen', regionWidth: 10 }), /regionHeight/);
  assert.match(inputRecordProblem({ kind: 'screen', window: 'x', regionWidth: 10, regionHeight: 10 }), /not both/);
  assert.match(inputRecordProblem({ kind: 'screen', regionX: -1 }), /regionX/);
});

test('ndi and decklink producers keep their stream modes and refuse a missing runtime', () => {
  const FULL = { ...MAC, elements: { ...MAC.elements, ndisrc: true, ndisrcdemux: true, ndisink: true, ndisinkcombiner: true, decklinkvideosrc: true, decklinkaudiosrc: true, decklinkvideosink: true, decklinkaudiosink: true } };
  const ndi = inputProducer('cam', { kind: 'stream', uri: 'ndi://HOST (Camera)', bandwidth: 100 }, FULL, [], OPTS)[0].value;
  assert.match(ndi.pipeline, /ndisrc ndi-name="HOST \(Camera\)" bandwidth=100/);
  assert.match(ndi.pipeline, new RegExp(`timeout=${NDI_TIMEOUT_MS} connect-timeout=${NDI_CONNECT_TIMEOUT_MS}`));
  assert.equal(ndi.has_video, true);
  assert.equal(ndi.has_audio, true);
  throwsCode(() => inputProducer('cam', { kind: 'stream', uri: 'ndi://x' }, { ...MAC, elements: {} }, [], OPTS), 'unavailable');
  const deck = inputProducer('sdi', { kind: 'decklink', deviceNumber: 0, stream: 'audio' }, FULL, [], OPTS)[0].value;
  assert.match(deck.pipeline, /^decklinkvideosrc .* ! fakesink sync=false async=false decklinkaudiosrc /);
  assert.equal(deck.has_video, false);
  assert.equal(deck.has_audio, true);
});

test('what a node can run is what its engine reports: the add menus mark a kind whose runtime is missing', () => {
  const FULL = { platform: 'darwin', elements: { avfvideosrc: true, d3d11screencapturesrc: true, ximagesrc: true, ndisrc: true, ndisrcdemux: true, ndisink: true, decklinkvideosrc: true, decklinkvideosink: true, textrender: true, glimagesink: true, udpsrc: true, rtpjitterbuffer: true, rtpL16depay: true, rtpL24depay: true } };
  for (const side of ['input', 'output']) for (const kind of ['ndi', 'decklink', 'text', 'screen', 'srt']) assert.deepEqual(missingFactories(FULL, side, kind), []);
  assert.deepEqual(missingFactories(FULL, 'input', 'aes67'), []);
  assert.deepEqual(missingFactories({ ...FULL, platform: 'linux' }, 'input', 'screen'), []);
  assert.deepEqual(missingFactories({ ...FULL, platform: 'linux', elements: { ...FULL.elements, ximagesrc: false } }, 'input', 'screen'), ['ximagesrc']);
  assert.deepEqual(missingFactories({ ...FULL, platform: 'win32', elements: { ...FULL.elements, d3d11screencapturesrc: false } }, 'input', 'screen'), ['d3d11screencapturesrc']);
  assert.deepEqual(missingFactories({ ...FULL, platform: 'darwin', elements: { ...FULL.elements, avfvideosrc: false } }, 'input', 'screen'), ['avfvideosrc']);
  const bare = { elements: { textrender: true, ndisrc: false, udpsrc: true } };
  assert.deepEqual(missingFactories(bare, 'input', 'ndi'), ['ndisrc', 'ndisrcdemux']);
  assert.deepEqual(missingFactories(bare, 'input', 'aes67'), ['rtpjitterbuffer', 'rtpL16depay', 'rtpL24depay']);
  assert.deepEqual(missingFactories(bare, 'input', 'text'), []);
  assert.deepEqual(missingFactories(bare, 'output', 'screen'), ['glimagesink']);
  assert.deepEqual(missingFactories(bare, 'output', 'srt'), [], 'a kind with no optional runtime is never marked');
  // An engine that has not reported (no status, or no elements in it) is not judged.
  assert.deepEqual(missingFactories(undefined, 'output', 'ndi'), []);
  assert.deepEqual(missingFactories({ state: 'running' }, 'output', 'ndi'), []);
});

test('a layer’s media and page producers are the same builders under ly=<c>=<n>=<side>', () => {
  const media = layerProducer('main', 10, 'a', { type: 'media', file: 'ograf/media/clip.mp4' }, MAC, OPTS)[0].value;
  assert.equal(media.id, 'ly=main=10=a');
  assert.equal(media.pipeline, 'uridecodebin3 uri="studio-file:ograf/media/clip.mp4"');
  const page = layerProducer('main', 11, 'b', { type: 'page', url: 'https://example.com/x' }, MAC, { ...OPTS, channel: CHANNEL })[0].value;
  assert.equal(page.has_audio, true);
  assert.deepEqual(layerProducer('main', 10, 'a', { type: 'input', input: 'cam1' }, MAC, OPTS), []);
  assert.deepEqual(layerProducer('main', 10, 'a', { type: 'route', channel: 'aux' }, MAC, OPTS), []);
});

// ── channels → ChannelSpec ──

test('a channel spec names producer, route and color sides and carries the meter subjects', () => {
  const layers = [
    { layer: 10, front: 'a', sides: { a: { type: 'media', file: 'ograf/media/clip.mp4' }, b: null }, hasAudio: { a: true } },
    { layer: 11, front: 'a', sides: { a: { type: 'input', input: 'cam1' }, b: null }, hasAudio: { a: true } },
    { layer: 12, front: 'a', sides: { a: { type: 'color', color: '#ff0000' }, b: null }, hasAudio: { a: false } },
    { layer: 13, front: 'b', sides: { a: null, b: { type: 'route', channel: 'aux' } }, hasAudio: { b: false } },
  ];
  const built = channelSpec('main', CHANNEL, layers, { routeSource: () => 'ch=aux' });
  assert.equal(built.key, 'gst/channel/main');
  assert.equal(built.value.owner, 'playout');
  assert.equal(built.value.fps, '50/1');
  assert.equal(built.value.meter, 'playout/main/@meter');
  assert.equal(built.value.loudness, 'playout/main/@loudness');
  assert.deepEqual(built.value.layers, [
    { layer: 10, front: 'a', a: { source: 'prod=ly=main=10=a', audio: true } },
    { layer: 11, front: 'a', a: { source: 'prod=in=cam1', audio: true } },
    { layer: 12, front: 'a', a: { source: 'color=#ff0000', audio: false } },
    { layer: 13, front: 'b', b: { source: 'ch=aux', audio: false } },
  ]);
});

// ── outputs → ConsumerSpec ──

const output = (kind, extra = {}) => ({ name: kind, kind, video: { bitrate: 6000, keyint: 50 }, audio: { bitrate: 128 }, ...extra });

test('an srt output is a ConsumerSpec whose chain links in_v and in_a and names pay elements', () => {
  const built = consumerSpec('main', 'srt1', output('stream', { uri: 'srt://10.0.0.9:9000' }), MAC);
  assert.equal(built.key, 'gst/consumer/out=main=srt1');
  assert.equal(built.value.channel, 'main');
  assert.equal(built.value.stream, 'audio_video');
  assert.equal(built.value.kind.type, 'pipeline');
  assert.match(built.value.kind.pipeline, /videoconvert n-threads=2 name=in_v ! vtenc_h264_hw /);
  assert.match(built.value.kind.pipeline, /audioconvert name=in_a ! audioresample/);
  assert.match(built.value.kind.pipeline, /vparse\. ! mpegtsmux alignment=7 name=mux aparse\. ! mux\./);
  assert.match(built.value.kind.pipeline, /srtsink uri="srt:\/\/10\.0\.0\.9:9000"/);
});

test('rtmp, rtsp serve/push, ndi and decklink outputs keep their old element properties', () => {
  const rtmp = consumerSpec('main', 'r', output('stream', { uri: 'rtmp://a/b', key: 'k' }), MAC).value;
  assert.match(rtmp.kind.pipeline, /flvmux streamable=true name=mux/);
  assert.match(rtmp.kind.pipeline, /rtmp2sink location="rtmp:\/\/a\/b\/k" async=false/);
  const serve = consumerSpec('main', 'rtsp1', output('stream', { uri: 'rtsp://0.0.0.0' }), MAC).value;
  assert.equal(serve.kind.mount, '/main/rtsp1');
  assert.match(serve.kind.pipeline, /rtph264pay config-interval=-1 pt=96 name=pay0/);
  const push = consumerSpec('main', 'rtsp2', output('stream', { uri: 'rtsp://dest/x' }), MAC).value;
  assert.match(push.kind.pipeline, /rtspclientsink location="rtsp:\/\/dest\/x" name="?sink"?/);
  const ndi = consumerSpec('main', 'ndi1', output('stream', { uri: 'ndi://PROGRAM', stream: 'audio_video' }), { ...MAC, elements: { ...MAC.elements, ndisink: true, ndisinkcombiner: true } }).value;
  assert.match(ndi.kind.pipeline, /ndisinkcombiner name=comb\.video/);
  assert.match(ndi.kind.pipeline, /ndisink ndi-name="PROGRAM" async=false/);
  const deck = consumerSpec('main', 'sdi', output('decklink', { deviceNumber: 0, stream: 'video' }), { ...MAC, elements: { ...MAC.elements, decklinkvideosink: true, decklinkaudiosink: true } }, { devices: [] }).value;
  assert.match(deck.kind.pipeline, /^videoconvert n-threads=2 name=in_v ! video\/x-raw.* ! decklinkvideosink device-number=0 mode="?1080p30"?/);
});


test('a recording output muxes the encoded program into a file under the files folder', () => {
  const built = consumerSpec('main', 'rec', output('record', { file: 'record-main.ts' }), MAC, { filesDir: '/studio/files' }).value;
  assert.equal(built.kind.type, 'pipeline');
  assert.match(built.kind.pipeline, /vparse\. ! mpegtsmux alignment=7 name=mux aparse\. ! mux\./);
  assert.match(built.kind.pipeline, /filesink location="studio-file:record-main\.ts"/);
  assert.equal(outputRecordProblem({ kind: 'record', file: '../outside.ts' }), 'file "../outside.ts" is not a path under the files folder');
});

test('a custom output is the operator’s own chain, and a custom input is one Producer', () => {
  const out = consumerSpec('main', 'custom', output('custom', {
    stream: 'video',
    pipeline: 'videoconvert name=in_v ! fakesink sync=false',
  }), MAC).value;
  assert.equal(out.kind.type, 'pipeline');
  assert.equal(out.kind.pipeline, 'videoconvert name=in_v ! fakesink sync=false');
  assert.equal(outputRecordProblem({ kind: 'custom', pipeline: '' }), 'a custom output needs a "pipeline"');

  const producer = inputProducer('mine', {
    kind: 'custom',
    pipeline: 'videotestsrc is-live=true pattern=smpte',
    hasVideo: true,
    hasAudio: false,
  }, MAC, [], OPTS)[0].value;
  assert.equal(producer.id, 'in=mine');
  assert.equal(producer.pipeline, 'videotestsrc is-live=true pattern=smpte');
  assert.equal(producer.has_video, true);
  assert.equal(producer.has_audio, false);
  assert.equal(inputRecordProblem({ kind: 'custom', pipeline: '' }), 'a custom input needs a "pipeline"');
});

test('the panels pre-fill their custom drafts from the shared module', () => {
  // The Inputs and Outputs panels start from the drafts in the shared module, so a draft is defined once.
  assert.deepEqual(PRODUCER_TEMPLATES.custom(PRODUCER_DRAFT), {
    pipeline: PRODUCER_DRAFT.pipeline,
    has_video: true,
    has_audio: false,
  });
  assert.equal(CONSUMER_TEMPLATES.custom({ pipeline: CONSUMER_DRAFT }).pipeline, CONSUMER_DRAFT);
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const shared = read('../pipelines.js');
  assert.doesNotMatch(shared, /^import /m, 'the shared module is dependency-free so the browser can load it');
  const records = read('../server/records.js');
  assert.match(records, /from '\.\.\/pipelines\.js'/, 'the record builder imports the shared templates');
  assert.match(records, /PRODUCER_TEMPLATES\.custom\(PRODUCER_DRAFT\)/);
  assert.doesNotMatch(records, /videotestsrc is-live=true pattern=smpte/, 'the custom input draft is not duplicated');
  assert.match(records, /CONSUMER_TEMPLATES\.custom\(\{ pipeline: CONSUMER_DRAFT \}\)/);
  assert.doesNotMatch(records, /fakesink sync=false/, 'the custom output draft is not duplicated');
  for (const panel of ['../panels/inputs.js', '../panels/outputs.js']) {
    const src = read(panel);
    assert.doesNotMatch(src, /from '\.\.\/pipelines\.js'|PRODUCER_TEMPLATES|CONSUMER_TEMPLATES|videotestsrc is-live=true pattern=smpte|fakesink sync=false/, `${panel} leaves the drafts to the backend`);
  }
});

test('a missing encoder is a no-encoder error before any pipeline is written', () => {
  throwsCode(() => consumerSpec('main', 'srt1', output('stream', { uri: 'srt://x:9000' }), { ...MAC, elements: {}, encoders: {} }), 'no-encoder');
});

test('the address of a stream output chooses the protocol, who calls, and the fields that count', () => {
  const NDI = { ...MAC, elements: { ...MAC.elements, ndisink: true, ndisinkcombiner: true } };
  const kindOf = (extra) => consumerSpec('main', 'o', output('stream', extra), NDI).value.kind;
  const chain = (extra) => kindOf(extra).pipeline;
  // This machine waits on its port, another host is called; `mode` says otherwise when it must.
  assert.match(chain({ uri: 'srt://0.0.0.0:9100', mode: 'auto' }), /mux\. ! srtsink uri="srt:\/\/0\.0\.0\.0:9100\?mode=listener" wait-for-connection=false$/);
  assert.match(chain({ uri: 'srt://10.0.0.9:9000', mode: 'auto' }), /mux\. ! queue .*! srtsink uri="srt:\/\/10\.0\.0\.9:9000"$/);
  assert.match(chain({ uri: 'srt://10.0.0.9:9000', mode: 'listener' }), /mode=listener/);
  // RTSP: this machine serves at the path of the address, another one is published to.
  assert.equal(kindOf({ uri: 'rtsp://0.0.0.0/program' }).mount, '/program');
  assert.equal(kindOf({ uri: 'rtsp:///live/one' }).mount, '/live/one');
  assert.equal(kindOf({ uri: 'rtsp://0.0.0.0/' }).mount, '/main/o');
  assert.equal(kindOf({ uri: 'rtsp://user:pw@server:8554/x' }).mount, undefined);
  assert.match(chain({ uri: 'rtsp://user:pw@server:8554/x' }), /rtspclientsink location="rtsp:\/\/user:pw@server:8554\/x"/);
  assert.match(chain({ uri: 'udp://239.0.0.1:5000' }), /mux\. ! udpsink host="239\.0\.0\.1" port=5000$/);
  assert.match(chain({ uri: 'ndi://Studio%20Program' }), /ndisink ndi-name="Studio Program" async=false$/);
  // One branch only: nothing waits for the other one, and its encoder is not needed.
  const video = chain({ uri: 'srt://0.0.0.0:9100', stream: 'video' });
  assert.match(video, /vparse\. ! mpegtsmux alignment=7 name=mux mux\. ! srtsink/);
  assert.doesNotMatch(video, /in_a|aparse/);
  const sound = chain({ uri: 'rtsp://0.0.0.0', stream: 'audio' });
  assert.match(sound, /aparse\. ! rtpmp4gpay pt=97 name=pay0$/, 'the server looks for pay0 first');
  assert.doesNotMatch(sound, /in_v|vparse/);
  assert.match(consumerSpec('main', 'r', output('record', { file: 'shared/x.ts', stream: 'audio' }), MAC).value.kind.pipeline, /aparse\. ! mpegtsmux .* mux\. ! filesink/);
  for (const [uri, why] of [
    [undefined, /needs an address/],
    ['10.0.0.9:9000', /does not say how to connect/],
    ['http://host/live.m3u8', /cannot be sent to http/],
    ['rtsp://0.0.0.0:8554/x', /leave the port out/],
    ['rtsp://0.0.0.0/a b', /is not made of letters/],
    ['udp://0.0.0.0:5000', /names where to send/],
    ['udp://10.0.0.9', /names where to send/],
    ['rtmp:///app', /names no server/],
    ['ndi://', /needs a name/],
  ]) assert.match(outputRecordProblem({ kind: 'stream', uri }), why, String(uri));
});

test('the encoder preference follows the platform and the software GPU', () => {
  assert.equal(platformOf({ platform: 'win32', elements: {} }), 'win32');
  assert.equal(platformOf({ platform: 'linux', elements: {} }), 'linux');
  assert.equal(platformOf({ platform: 'darwin', elements: {} }), 'darwin');
  assert.equal(chooseEncoder('h264', MAC, platformOf(MAC)).factory, 'vtenc_h264_hw');
  assert.equal(chooseEncoder('h264', { ...MAC, elements: { vtenc_h264_hw: true }, encoders: { video: [], audio: [] } }).factory, 'vtenc_h264_hw');
  const software = { gpu: { software: true }, elements: { x264enc: true, vtenc_h264_hw: true }, encoders: { video: [], audio: [] } };
  assert.equal(chooseEncoder('h264', software).factory, 'x264enc', 'the software encoder comes first on a software GPU');
});

test('the input and output write checks refuse bad SRT, NDI and DeckLink fields', () => {
  assert.equal(inputRecordProblem({ kind: 'stream', uri: 'srt://:9000?mode=listener' }), null);
  assert.match(inputRecordProblem({ kind: 'stream', uri: 'srt://host:9000?bare' }), /has no value/);
  assert.match(inputRecordProblem({ kind: 'stream', uri: 'ndi://' }), /needs a name/);
  assert.match(outputRecordProblem({ kind: 'decklink', decklinkMode: 'nope' }), /mode/);
  assert.match(outputRecordProblem({ kind: 'stream', uri: 'srt://x:9000', layers: [0, 2] }), /"layers" is not supported/);
});

test('SRT settings and the queue follow the same rules as before', () => {
  assert.deepEqual(parseSrtUri('srt://[::1]:9000?latency=200').host, '::1');
  assert.equal(srtQueueTime(SRT_DEFAULT_LATENCY), 3000 * 1_000_000);
  assert.equal(decklinkFramerate('1080i50'), '25/1');
  assert.equal(decklinkFramerate('1080p5994'), '60000/1001');
  assert.equal(ENCODERS.h264.x264enc.software, true);
});
