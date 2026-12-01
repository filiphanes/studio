/**
 * The gst-launch fragments the UI pre-fills and the server composes (GST.md §7).
 *
 * This module is pure and imports nothing, so both sides use it: the panels import it over HTTP as
 * `/ext/playout/pipelines.js` (there is no build step and no import map entry to keep), and
 * `server/templates.js` imports it in Node and re-exports the public names. The record builders (which turn a
 * playout record into a `ProducerSpec` / `ChannelSpec` / `ConsumerSpec`) stay server-side; only the pipeline
 * strings and the drafts the operator edits live here.
 */

// ── gst-launch helpers ──────────────────────────────────────────────────────────────────────────────

/** One gst-launch property: strings are quoted and escaped, everything else is written as it is. */
export const prop = (name, value) => {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return `${name}="${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return `${name}=${value}`;
};

export const props = (values) =>
  Object.entries(values ?? {})
    .map(([name, value]) => prop(name, value))
    .filter(Boolean)
    .join(' ');

/** An element and its properties, as one gst-launch token. */
export const element = (factory, values) => `${factory}${props(values) ? ` ${props(values)}` : ''}`;

// ── SRT queue ───────────────────────────────────────────────────────────────────────────────────────

const MS = 1_000_000; // ns per ms

export const SRT_DEFAULT_LATENCY = 125;
/** The queue in front of a calling `srtsink` holds `latency + 2 s`, and at least 3 s of media. */
export const SRT_QUEUE_MARGIN_MS = 2000;
export const SRT_QUEUE_MIN_MS = 3000;
export const srtQueueTime = (latency = SRT_DEFAULT_LATENCY) =>
  Math.max(latency + SRT_QUEUE_MARGIN_MS, SRT_QUEUE_MIN_MS) * MS;

// ── drafts ──────────────────────────────────────────────────────────────────────────────────────────

/** What a new custom input starts from: a valid, quiet source the operator replaces. Template input shape. */
export const PRODUCER_DRAFT = Object.freeze({
  pipeline: 'videotestsrc is-live=true pattern=smpte',
  hasVideo: true,
  hasAudio: false,
});

/** What a new custom output starts from: a video-only chain with the required `in_v` entry element. */
export const CONSUMER_DRAFT = 'videoconvert n-threads=2 name=in_v ! fakesink sync=false';

// ── producer templates (GST.md §7.1) ────────────────────────────────────────────────────────────────

/**
 * Producer pipelines the UI offers. `custom` is the operator's own gst-launch string. Each returns the
 * `ProducerSpec` fields (`pipeline`, `has_video`, `has_audio`).
 */
export const PRODUCER_TEMPLATES = Object.freeze({
  srt: ({ uri, latency = 200 }) => ({
    pipeline: `fallbacksrc uri="${uri}" timeout=${(2000 + latency) * 1_000_000} restart-timeout=2000000000 retry-timeout=${Number.MAX_SAFE_INTEGER} restart-on-eos=true`,
    has_video: true,
    has_audio: true,
  }),
  rtsp: ({ uri, latency = 200, transport = 'udp+tcp' }) => ({
    pipeline: `rtspsrc location="${uri}" latency=${latency} protocols="${transport}" name=src src. ! decodebin name=dv src. ! decodebin name=da`,
    has_video: true,
    has_audio: true,
  }),
  file: ({ fileUri: uri, isImage = false, hasAudio = true }) => ({
    pipeline: isImage ? `uridecodebin3 uri="${uri}" ! imagefreeze is-live=true` : `uridecodebin3 uri="${uri}"`,
    has_video: true,
    has_audio: isImage ? false : hasAudio,
  }),
  audioFile: ({ fileUri: uri }) => ({ pipeline: `uridecodebin3 uri="${uri}"`, has_video: false, has_audio: true }),
  webcam: ({ element: factory, values = {}, mode }) => {
    const caps = mode
      ? ` ! video/x-raw,width=${mode.width},height=${mode.height}${mode.frameRate ? `,framerate=${mode.frameRate}/1` : ''} ! queue name=out`
      : ' ! queue name=out';
    return { pipeline: `${factory}${props(values) ? ` ${props(values)}` : ''}${caps}`, has_video: true, has_audio: false };
  },
  ndi: ({ ndiName, url, bandwidth = 100, stream = 'audio_video' }) => ({
    pipeline: `ndisrc ${ndiName ? `ndi-name="${ndiName}"` : `url-address="${url}"`} bandwidth=${bandwidth} timeout=5000 connect-timeout=10000 ! ndisrcdemux name=d`,
    has_video: stream !== 'audio',
    has_audio: stream !== 'video',
  }),
  decklink: ({ deviceNumber = 0, mode = 'auto', connection = 'auto', videoFormat = 'auto', audioChannels = 2, stream = 'audio_video' }) => {
    const audioConn = ['sdi', 'hdmi', 'optical-sdi'].includes(connection) ? 'embedded' : 'auto';
    const video = element('decklinkvideosrc', { 'device-number': deviceNumber, mode, connection, 'video-format': videoFormat });
    const audio = element('decklinkaudiosrc', { 'device-number': deviceNumber, connection: audioConn, channels: String(audioChannels) });
    return {
      pipeline: stream === 'audio' ? `${video} ! fakesink sync=false async=false ${audio}` : stream === 'video' ? video : `${video} ${audio}`,
      has_video: stream !== 'audio',
      has_audio: stream !== 'video',
    };
  },
  page: ({ url, browser, width = 1920, height = 1080, fps = '50/1' }) => {
    const caps = `video/x-raw,format=BGRA,width=${width},height=${height},framerate=${fps}`;
    return {
      pipeline:
        browser === 'wpe'
          ? `wpesrc location="${url}" draw-background=false ! ${caps} ! queue name=out`
          : `cefsrc url="${url}" ! ${caps} ! cefdemux name=d d.video ! queue name=out`,
      has_video: true,
      has_audio: false,
    };
  },
  color: ({ argb, fps = '50/1' }) => ({
    pipeline: `videotestsrc is-live=true pattern="solid-color" foreground-color=${argb} ! video/x-raw,format=RGBA,width=320,height=180,framerate=${fps} ! queue name=out`,
    has_video: true,
    has_audio: false,
  }),
  custom: ({ pipeline, hasAudio = true, hasVideo = true }) => ({ pipeline, has_video: hasVideo, has_audio: hasAudio }),
});

// ── consumer templates (GST.md §7.2) ────────────────────────────────────────────────────────────────

/**
 * Encoded output chains the UI offers; the Consumer builder links `in_v` / `in_a` into them. `draft` is the
 * starting point of a custom output (video only, so it needs no audio entry).
 */
export const CONSUMER_TEMPLATES = Object.freeze({
  srt: ({ uri, latency = SRT_DEFAULT_LATENCY, listener = false }) => ({
    video: 'videoconvert n-threads=2 name=in_v',
    audio: 'audioconvert name=in_a ! audioresample ! audio/x-raw,rate=48000,channels=2',
    mux: `mpegtsmux alignment=7`,
    sink: listener ? `srtsink uri="${uri}"` : `queue leaky=downstream max-size-buffers=0 max-size-bytes=0 max-size-time=${srtQueueTime(latency)} ! srtsink uri="${uri}"`,
  }),
  rtmp: ({ location }) => ({
    video: 'videoconvert n-threads=2 name=in_v',
    audio: 'audioconvert name=in_a ! audioresample ! audio/x-raw,rate=48000,channels=2',
    mux: 'flvmux streamable=true',
    sink: `rtmp2sink async=false location="${location}"`,
  }),
  rtspServe: ({ mount }) => ({
    video: 'videoconvert n-threads=2 name=in_v',
    audio: 'audioconvert name=in_a ! audioresample ! audio/x-raw,rate=48000,channels=2',
    pay: 'rtph264pay config-interval=-1 pt=96 name=pay0 rtpmp4gpay pt=97 name=pay1',
    mount,
  }),
  rtspPush: ({ location }) => ({
    video: 'videoconvert n-threads=2 name=in_v',
    audio: 'audioconvert name=in_a ! audioresample ! audio/x-raw,rate=48000,channels=2',
    sink: `rtspclientsink location="${location}" name=sink`,
  }),
  ndi: ({ ndiName, stream = 'audio_video' }) => ({
    video: stream === 'audio' ? null : 'videoconvert n-threads=2 name=in_v',
    audio: stream === 'video' ? null : 'audioconvert name=in_a ! audioresample ! audio/x-raw,format=F32LE,layout=interleaved',
    sink: `ndisinkcombiner name=comb ${stream === 'audio_video' ? 'comb. ! ' : ''}ndisink ndi-name="${ndiName}" async=false`,
  }),
  file: ({ location }) => ({
    video: 'videoconvert n-threads=2 name=in_v',
    audio: 'audioconvert name=in_a ! audioresample ! audio/x-raw,rate=48000,channels=2',
    mux: 'mpegtsmux alignment=7',
    sink: `filesink location="${location}"`,
  }),
  draft: () => ({ pipeline: CONSUMER_DRAFT }),
  custom: ({ pipeline }) => ({ pipeline }),
});
