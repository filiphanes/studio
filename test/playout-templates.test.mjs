/**
 * The playout templates (GST.md §7): the pure builders that turn playout records into ProducerSpec,
 * ChannelSpec and ConsumerSpec values, plus the input/output validators the UI and the backend share.
 *
 *   node --test test/playout-templates.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CONSUMER_DRAFT, PRODUCER_DRAFT } from '../ext/playout/pipelines.js';
import {
  channelSpec,
  chooseEncoder,
  consumerSpec,
  CONSUMER_TEMPLATES,
  decklinkFramerate,
  ENCODERS,
  fileUri,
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
  PRODUCER_TEMPLATES,
  srtQueueTime,
  SRT_DEFAULT_LATENCY,
  subChannelSpec,
} from '../ext/playout/server/templates.js';

const OPTS = { filesDir: '/studio/files', httpUrl: 'http://127.0.0.1:8080' };
const MAC = { gpu: { backend: 'metal', adapter: 'Apple M5', software: false }, browser: 'cef', display: { available: true }, elements: { appsink: true, autoaudiosink: true, vtenc_h264_hw: true, x264enc: true, avenc_aac: true, opusenc: true }, encoders: { video: ['x264enc'], audio: ['avenc_aac', 'opusenc'] } };
const CHANNEL = { name: 'Program', width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000' };
const throwsCode = (fn, code) => assert.throws(fn, (err) => err instanceof GraphError && err.code === code, `GraphError ${code}`);

// ── helpers ──

test('fraction writes NTSC rates as N×1000/1001 and integers as N/1', () => {
  assert.equal(fraction(50), '50/1');
  assert.equal(fraction(29.97), '30000/1001');
  assert.equal(fraction(23.976), '24000/1001');
  assert.throws(() => fraction(0), /positive/);
});

test('fileUri accepts a path under the files root and a /files URL, and refuses traversal', () => {
  assert.equal(fileUri('/studio/files', 'ograf/media/clip a.mp4'), 'file:///studio/files/ograf/media/clip%20a.mp4');
  assert.equal(fileUri('/studio/files', '/files/ograf/media/clip%20a.mp4'), 'file:///studio/files/ograf/media/clip%20a.mp4');
  throwsCode(() => fileUri('/studio/files', '../secret.mp4'), 'invalid-file');
  throwsCode(() => fileUri('/studio/files', '/etc/passwd'), 'invalid-file');
});

test('pageUrl keeps absolute URLs and resolves a relative one against the hub', () => {
  assert.equal(pageUrl('https://example.com/x', 'http://hub'), 'https://example.com/x');
  assert.equal(pageUrl('/ograf/r/main/output.html', 'http://hub:8080'), 'http://hub:8080/ograf/r/main/output.html');
  throwsCode(() => pageUrl('/x', ''), 'no-http-url');
});

// ── inputs → ProducerSpec ──

test('an srt input is one fallbacksrc producer with the validated connection in its URI', () => {
  const list = inputProducer('cam1', { kind: 'srt', uri: 'srt://:9000', mode: 'listener', latency: 120, passphrase: 'pass word+1', streamid: '#!::r=live' }, MAC, [], OPTS);
  assert.equal(list[0].key, 'gst.producer.in=cam1');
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

test('a media input takes the channel’s live file, freezes a still and keeps an audio file video-less', () => {
  const input = { kind: 'media', channel: 'main' };
  const live = { file: '/files/ograf/media/clip.mp4', itemKind: 'video' };
  const video = inputProducer('playback', input, MAC, [], { ...OPTS, live, hasAudio: true })[0].value;
  assert.equal(video.pipeline, 'uridecodebin3 uri="file:///studio/files/ograf/media/clip.mp4"');
  assert.equal(video.has_video, true);
  assert.equal(video.has_audio, true);
  const image = inputProducer('playback', input, MAC, [], { ...OPTS, live: { file: 'ograf/media/still.png', itemKind: 'image' } })[0].value;
  assert.equal(image.pipeline, 'uridecodebin3 uri="file:///studio/files/ograf/media/still.png" ! imagefreeze is-live=true');
  assert.equal(image.has_audio, false);
  const audio = inputProducer('playback', input, MAC, [], { ...OPTS, live: { file: 'ograf/media/track.mp3', itemKind: 'audio' } })[0].value;
  assert.equal(audio.has_video, false);
  assert.equal(audio.has_audio, true);
  const blank = inputProducer('playback', input, MAC, [], { ...OPTS, live: { file: 'ograf/media/still.png', itemKind: 'image', blank: true } })[0].value;
  assert.match(blank.pipeline, /videotestsrc .*pattern="?solid-color"?/);
  assert.equal(blank.has_audio, false);
  assert.deepEqual(inputProducer('playback', input, MAC, [], { ...OPTS, live: { file: null } }), []);
});

test('rtsp uses one rtspsrc and a decodebin per stream; page uses the engine browser', () => {
  const rtsp = inputProducer('cam2', { kind: 'rtsp', uri: 'rtsp://10.0.0.2/live', latency: 200, transport: 'tcp' }, MAC, [], OPTS)[0].value;
  assert.match(rtsp.pipeline, /^rtspsrc location="rtsp:\/\/10\.0\.0\.2\/live" latency=200 protocols="?tcp"? name="?src"?/);
  assert.match(rtsp.pipeline, /src\. ! decodebin name=dv src\. ! decodebin name=da/);
  const page = inputProducer('page', { kind: 'page', pageUrl: '/ograf/r/main/output.html' }, MAC, [], OPTS)[0].value;
  assert.match(page.pipeline, /^cefsrc url="http:\/\/127\.0\.0\.1:8080\/ograf\/r\/main\/output\.html"/);
  assert.equal(page.has_audio, false);
  throwsCode(() => inputProducer('page', { kind: 'page', pageUrl: '/x' }, { ...MAC, browser: null }, [], OPTS), 'no-browser');
});

test('a color input is a live solid source with no sound', () => {
  const spec = inputProducer('red', { kind: 'color', color: '#ff0000' }, MAC, [], OPTS)[0].value;
  assert.match(spec.pipeline, /videotestsrc .*foreground-color=4294901760/);
  assert.match(spec.pipeline, /video\/x-raw,format=RGBA,width=320,height=180,framerate=50\/1 ! queue name=out/);
  assert.equal(spec.has_audio, false);
});

test('ndi and decklink producers keep their stream modes and refuse a missing runtime', () => {
  const FULL = { ...MAC, elements: { ...MAC.elements, ndisrc: true, ndisrcdemux: true, ndisink: true, ndisinkcombiner: true, decklinkvideosrc: true, decklinkaudiosrc: true, decklinkvideosink: true, decklinkaudiosink: true } };
  const ndi = inputProducer('cam', { kind: 'ndi', ndiName: 'HOST (Camera)', bandwidth: 100 }, FULL, [], OPTS)[0].value;
  assert.match(ndi.pipeline, /ndisrc ndi-name="HOST \(Camera\)" bandwidth=100/);
  assert.match(ndi.pipeline, new RegExp(`timeout=${NDI_TIMEOUT_MS} connect-timeout=${NDI_CONNECT_TIMEOUT_MS}`));
  assert.equal(ndi.has_video, true);
  assert.equal(ndi.has_audio, true);
  throwsCode(() => inputProducer('cam', { kind: 'ndi', ndiName: 'x' }, { ...MAC, elements: {} }, [], OPTS), 'unavailable');
  const deck = inputProducer('sdi', { kind: 'decklink', deviceNumber: 0, stream: 'audio' }, FULL, [], OPTS)[0].value;
  assert.match(deck.pipeline, /^decklinkvideosrc .* ! fakesink sync=false async=false decklinkaudiosrc /);
  assert.equal(deck.has_video, false);
  assert.equal(deck.has_audio, true);
});

test('a layer’s media and page producers are the same builders under ly=<c>=<n>=<side>', () => {
  const media = layerProducer('main', 10, 'a', { type: 'media', file: 'ograf/media/clip.mp4' }, MAC, OPTS)[0].value;
  assert.equal(media.id, 'ly=main=10=a');
  assert.equal(media.pipeline, 'uridecodebin3 uri="file:///studio/files/ograf/media/clip.mp4"');
  const page = layerProducer('main', 11, 'b', { type: 'page', url: 'https://example.com/x' }, MAC, { ...OPTS, channel: CHANNEL })[0].value;
  assert.equal(page.has_audio, false);
  assert.deepEqual(layerProducer('main', 10, 'a', { type: 'input', input: 'cam1' }, MAC, OPTS), []);
  assert.deepEqual(layerProducer('main', 10, 'a', { type: 'route', channel: 'aux' }, MAC, OPTS), []);
});

// ── channels → ChannelSpec ──

test('a channel spec names producer, route and colour sides and carries the meter subjects', () => {
  const layers = [
    { layer: 10, front: 'a', sides: { a: { type: 'media', file: 'ograf/media/clip.mp4' }, b: null }, hasAudio: { a: true } },
    { layer: 11, front: 'a', sides: { a: { type: 'input', input: 'cam1' }, b: null }, hasAudio: { a: true } },
    { layer: 12, front: 'a', sides: { a: { type: 'color', color: '#ff0000' }, b: null }, hasAudio: { a: false } },
    { layer: 13, front: 'b', sides: { a: null, b: { type: 'route', channel: 'aux' } }, hasAudio: { b: false } },
  ];
  const built = channelSpec('main', CHANNEL, layers, { routeSource: () => 'ch=aux' });
  assert.equal(built.key, 'gst.channel.main');
  assert.equal(built.value.owner, 'playout');
  assert.equal(built.value.fps, '50/1');
  assert.equal(built.value.meter, 'playout.main.meter');
  assert.equal(built.value.loudness, 'playout.main.loudness');
  assert.deepEqual(built.value.layers, [
    { layer: 10, front: 'a', a: { source: 'prod=ly=main=10=a', audio: true } },
    { layer: 11, front: 'a', a: { source: 'prod=in=cam1', audio: true } },
    { layer: 12, front: 'a', a: { source: 'color=#ff0000', audio: false } },
    { layer: 13, front: 'b', b: { source: 'ch=aux', audio: false } },
  ]);
});

test('a sub-mix is a second channel: the range’s layers, video only, transparent above 0', () => {
  const layers = [
    { layer: 1, front: 'a', sides: { a: { type: 'color', color: '#ff0000' } } },
    { layer: 2, front: 'b', sides: { a: null, b: { type: 'media', file: 'ograf/media/b.mp4' } } },
  ];
  const upper = subChannelSpec('pip', CHANNEL, layers, { min: 1, max: 2 });
  assert.equal(upper.key, 'gst.channel.sub=pip=1=2');
  assert.equal(upper.value.background, 'none');
  assert.deepEqual(upper.value.layers, [
    { layer: 1, front: 'a', a: { source: 'color=#ff0000', audio: false } },
    { layer: 2, front: 'a', a: { source: 'prod=ly=pip=2=b', audio: false } },
  ]);
  const clean = subChannelSpec('pip', CHANNEL, layers, { min: 0, max: 2 });
  assert.equal(clean.value.background, '#000000');
});

// ── outputs → ConsumerSpec ──

const output = (kind, extra = {}) => ({ name: kind, kind, video: { bitrate: 6000, keyint: 50 }, audio: { bitrate: 128 }, ...extra });

test('an srt output is a ConsumerSpec whose chain links in_v and in_a and names pay elements', () => {
  const built = consumerSpec('main', 'srt1', output('srt', { url: 'srt://10.0.0.9:9000', mode: 'caller' }), MAC);
  assert.equal(built.key, 'gst.consumer.out=main=srt1');
  assert.equal(built.value.channel, 'main');
  assert.equal(built.value.stream, 'audio_video');
  assert.equal(built.value.kind.type, 'pipeline');
  assert.match(built.value.kind.pipeline, /videoconvert n-threads=2 name=in_v ! vtenc_h264_hw /);
  assert.match(built.value.kind.pipeline, /audioconvert name=in_a ! audioresample/);
  assert.match(built.value.kind.pipeline, /vparse\. ! mpegtsmux alignment=7 name=mux aparse\. ! mux\./);
  assert.match(built.value.kind.pipeline, /srtsink uri="srt:\/\/10\.0\.0\.9:9000"/);
});

test('rtmp, rtsp serve/push, ndi and decklink outputs keep their old element properties', () => {
  const rtmp = consumerSpec('main', 'r', output('rtmp', { url: 'rtmp://a/b', key: 'k' }), MAC).value;
  assert.match(rtmp.kind.pipeline, /flvmux streamable=true name=mux/);
  assert.match(rtmp.kind.pipeline, /rtmp2sink location="rtmp:\/\/a\/b\/k" async=false/);
  const serve = consumerSpec('main', 'rtsp1', output('rtsp', { mode: 'serve' }), MAC).value;
  assert.equal(serve.kind.mount, '/main/rtsp1');
  assert.match(serve.kind.pipeline, /rtph264pay config-interval=-1 pt=96 name=pay0/);
  const push = consumerSpec('main', 'rtsp2', output('rtsp', { mode: 'push', url: 'rtsp://dest/x' }), MAC).value;
  assert.match(push.kind.pipeline, /rtspclientsink location="rtsp:\/\/dest\/x" name="?sink"?/);
  const ndi = consumerSpec('main', 'ndi1', output('ndi', { ndiName: 'PROGRAM', stream: 'audio_video' }), { ...MAC, elements: { ...MAC.elements, ndisink: true, ndisinkcombiner: true } }).value;
  assert.match(ndi.kind.pipeline, /ndisinkcombiner name=comb\.video/);
  assert.match(ndi.kind.pipeline, /ndisink ndi-name="PROGRAM" async=false/);
  const deck = consumerSpec('main', 'sdi', output('decklink', { deviceNumber: 0, stream: 'video' }), { ...MAC, elements: { ...MAC.elements, decklinkvideosink: true, decklinkaudiosink: true } }, { devices: [] }).value;
  assert.match(deck.kind.pipeline, /^videoconvert n-threads=2 name=in_v ! video\/x-raw.* ! decklinkvideosink device-number=0 mode="?1080p25"?/);
});

test('a screen output is a native window kind, not a pipeline, and needs a window server', () => {
  const built = consumerSpec('main', 'wall', output('screen', { display: 1, fullscreen: false, width: 1024, height: 576 }), MAC).value;
  assert.deepEqual(built.kind, { type: 'screen', mode: 'window', display: 1, title: 'screen', width: 1024, height: 576 });
  assert.equal(built.stream, 'audio_video');
  throwsCode(() => consumerSpec('main', 'wall', output('screen'), { ...MAC, display: { available: false } }), 'unavailable');
});

test('an output range reads the sub-mix for video and keeps the channel mix for audio', () => {
  const built = consumerSpec('main', 'clean', output('srt', { url: 'srt://127.0.0.1:9000', mode: 'listener', layers: [0, 10] }), MAC).value;
  assert.equal(built.channel, 'sub=main=0=10');
  assert.equal(built.audio_source, 'ch=main');
});

test('a recording output muxes the encoded program into a file under the files folder', () => {
  const built = consumerSpec('main', 'rec', output('record', { file: 'record-main.ts' }), MAC, { filesDir: '/studio/files' }).value;
  assert.equal(built.kind.type, 'pipeline');
  assert.match(built.kind.pipeline, /vparse\. ! mpegtsmux alignment=7 name=mux aparse\. ! mux\./);
  assert.match(built.kind.pipeline, /filesink location="\/studio\/files\/record-main\.ts"/);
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

test('the UI templates expose the producer and consumer chains the panels pre-fill', () => {
  const producer = PRODUCER_TEMPLATES.srt({ uri: 'srt://10.0.0.9:9000', latency: 200 });
  assert.match(producer.pipeline, /^fallbacksrc uri="srt:\/\/10\.0\.0\.9:9000" timeout=2200000000/);
  assert.deepEqual(producer.has_video, true);
  assert.deepEqual(producer.has_audio, true);
  const custom = PRODUCER_TEMPLATES.custom({ pipeline: 'videotestsrc', hasVideo: false, hasAudio: true });
  assert.deepEqual(custom, { pipeline: 'videotestsrc', has_video: false, has_audio: true });
  assert.equal(CONSUMER_TEMPLATES.custom({ pipeline: 'videoconvert name=in_v' }).pipeline, 'videoconvert name=in_v');
  assert.match(CONSUMER_TEMPLATES.file({ location: '/tmp/out.ts' }).sink, /filesink location="\/tmp\/out.ts"/);

  // The panels take both drafts from the shared module, so the UI and the server builders pre-fill one value.
  assert.deepEqual(PRODUCER_TEMPLATES.custom(PRODUCER_DRAFT), {
    pipeline: PRODUCER_DRAFT.pipeline,
    has_video: true,
    has_audio: false,
  });
  assert.equal(CONSUMER_TEMPLATES.custom({ pipeline: CONSUMER_DRAFT }).pipeline, CONSUMER_DRAFT);
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const shared = read('../ext/playout/pipelines.js');
  assert.doesNotMatch(shared, /^import /m, 'the shared module is dependency-free so the browser can load it');
  const inputs = read('../ext/playout/panels/inputs.js');
  const outputs = read('../ext/playout/panels/outputs.js');
  assert.match(inputs, /from '\.\.\/pipelines\.js'/, 'the Inputs panel imports the shared templates');
  assert.match(inputs, /PRODUCER_TEMPLATES\.custom\(PRODUCER_DRAFT\)/);
  assert.doesNotMatch(inputs, /videotestsrc is-live=true pattern=smpte/, 'the custom input draft is not duplicated');
  assert.match(outputs, /from '\.\.\/pipelines\.js'/, 'the Outputs panel imports the shared templates');
  assert.match(outputs, /CONSUMER_TEMPLATES\.custom\(\{ pipeline: CONSUMER_DRAFT \}\)/);
  assert.doesNotMatch(outputs, /fakesink sync=false/, 'the custom output draft is not duplicated');
});

test('a missing encoder is a no-encoder error before any pipeline is written', () => {
  throwsCode(() => consumerSpec('main', 'srt1', output('srt', { url: 'srt://x:9000' }), { ...MAC, elements: {}, encoders: {} }), 'no-encoder');
});

test('the encoder preference follows the platform and the software GPU', () => {
  assert.equal(chooseEncoder('h264', MAC, platformOf(MAC)).factory, 'vtenc_h264_hw');
  assert.equal(chooseEncoder('h264', { ...MAC, elements: { vtenc_h264_hw: true }, encoders: { video: [], audio: [] } }).factory, 'vtenc_h264_hw');
  const software = { gpu: { software: true }, elements: { x264enc: true, vtenc_h264_hw: true }, encoders: { video: [], audio: [] } };
  assert.equal(chooseEncoder('h264', software).factory, 'x264enc', 'the software encoder comes first on a software GPU');
});

test('the input and output write checks refuse bad SRT, NDI and DeckLink fields', () => {
  assert.equal(inputRecordProblem({ kind: 'srt', uri: 'srt://:9000?mode=listener' }), null);
  assert.match(inputRecordProblem({ kind: 'srt', uri: 'srt://host:9000?bare' }), /has no value/);
  assert.match(inputRecordProblem({ kind: 'ndi' }), /needs "ndiName" or "url"/);
  assert.match(outputRecordProblem({ kind: 'decklink', decklinkMode: 'nope' }), /mode/);
  assert.match(outputRecordProblem({ kind: 'rtsp', mode: 'push' }), /rtsp push output needs/);
  assert.equal(outputRecordProblem({ kind: 'srt', url: 'srt://x:9000', layers: [0, 2] }), null);
});

test('SRT settings and the queue follow the same rules as before', () => {
  assert.deepEqual(parseSrtUri('srt://[::1]:9000?latency=200').host, '::1');
  assert.equal(srtQueueTime(SRT_DEFAULT_LATENCY), 3000 * 1_000_000);
  assert.equal(decklinkFramerate('1080i50'), '25/1');
  assert.equal(decklinkFramerate('1080p5994'), '60000/1001');
  assert.equal(ENCODERS.h264.x264enc.software, true);
});
