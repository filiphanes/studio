/**
 * The gst-launch fragments the UI pre-fills and the server composes.
 *
 * This module is pure and imports nothing, so both sides use it: the panels import it over HTTP as
 * `/n/playout/pipelines.js` (there is no build step and no import map entry to keep), and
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

// ── optional runtimes ───────────────────────────────────────────────────────────────────────────────

/**
 * The factories each kind needs that a machine may lack (an optional plugin or driver), by side. An engine reports
 * what it has in `gst/<node>/status` field `elements`, so what a node can run is a property of that node, not of
 * the extension: the server refuses such a record as `unavailable`, and the add menus mark the kinds the node
 * playout drives cannot run. The server adds the audio factories a record's stream needs on top of these.
 */
export const RUNTIME_FACTORIES = Object.freeze({
  input: Object.freeze({
    ndi: ['ndisrc', 'ndisrcdemux'],
    decklink: ['decklinkvideosrc'],
    text: ['textrender'],
    aes67: ['udpsrc', 'rtpjitterbuffer', 'rtpL16depay', 'rtpL24depay'],
  }),
  output: Object.freeze({ ndi: ['ndisink'], decklink: ['decklinkvideosink'], screen: ['glimagesink'] }),
});

/**
 * The factories of `kind` (on `side`, `input` or `output`) the engine status reports missing. Empty while there
 * is no status or it lists no elements: an engine that has not reported is not judged.
 */
export function missingFactories(status, side, kind) {
  const elements = status?.elements;
  if (!elements || typeof elements !== 'object') return [];
  return (RUNTIME_FACTORIES[side]?.[kind] ?? []).filter((factory) => elements[factory] !== true);
}

// ── drafts ──────────────────────────────────────────────────────────────────────────────────────────

/** What a new custom input starts from: a valid, quiet source the operator replaces. Template input shape. */
export const PRODUCER_DRAFT = Object.freeze({
  pipeline: 'videotestsrc is-live=true pattern=smpte',
  hasVideo: true,
  hasAudio: false,
});

/** What a new custom output starts from: a video-only chain with the required `in_v` entry element. */
export const CONSUMER_DRAFT = 'videoconvert n-threads=2 name=in_v ! fakesink sync=false';

// ── producer drafts ───────────────────────────────────────────────────────────────────

/**
 * Producer pipelines the UI offers. The only one the panels use is `custom`, the operator's own gst-launch
 * string; it returns the `ProducerSpec` fields (`pipeline`, `has_video`, `has_audio`).
 */
export const PRODUCER_TEMPLATES = Object.freeze({
  custom: ({ pipeline, hasAudio = true, hasVideo = true }) => ({ pipeline, has_video: hasVideo, has_audio: hasAudio }),
});

// ── consumer drafts ───────────────────────────────────────────────────────────────────

/**
 * Encoded output chains the UI offers. The only one the panels use is `custom`: the operator's own chain,
 * starting from `CONSUMER_DRAFT` (video only, so it needs no audio entry).
 */
export const CONSUMER_TEMPLATES = Object.freeze({
  custom: ({ pipeline }) => ({ pipeline }),
});
