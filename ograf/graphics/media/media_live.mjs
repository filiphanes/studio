/**
 * LIVE VIDEO: a channel or an input of Playout, live from the GStreamer engine over WebRTC (WHEP, ext/playout/README.md).
 *
 * Fields: source (`<channel>` or `input/<input>`), fit, volume.
 *
 * - It is connected only while it is on air: the engine encodes a source, and keeps an input open, while somebody watches.
 * - What is on screen stays, and runs, until the next source has a picture. When the connection is lost, the last
 *   picture stays until it is back.
 */
import BaseGraphic, { FADE_MS } from '../_base.mjs';
import { playMedia } from '@studio/media-play';
import { WhepClient } from '/n/playout/whep-client.js';

const FITS = ['contain', 'cover', 'fill'];
/** A source that does not exist is asked for again after this long (ms): somebody may add it. */
const AGAIN_MS = 5000;

/** Whether this browser can play the stream: a build without the licensed codecs may not. */
function playsH264() {
  const codecs = globalThis.RTCRtpReceiver?.getCapabilities?.('video')?.codecs;
  return !codecs || codecs.some((c) => /h264/i.test(c.mimeType));
}

class Graphic extends BaseGraphic {
  constructor() {
    super();
    this.type = 'media-live';
    this.__source = '';
    this.__client = null; // the connection to the source
    this.__coming = null; // its <video>, unseen until it has a picture
    this.__shown = null; // { el, client }: what is on screen
    this.stage.innerHTML = `
      <style>
        .ograf-LV { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; overflow: hidden; }
        .ograf-LV video, .ograf-LV canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: var(--fit, contain); display: block; }
        .ograf-LV p { margin: 0; color: rgba(255,255,255,.5); font: 1.2vw Arial, sans-serif; text-align: center; }
      </style>
      <div class="ograf-LV"><p></p></div>`;
    this.on(window, 'pagehide', () => this.__close());
  }

  applyPosition() {} // the picture takes the whole frame

  render() {
    const source = String(this.get('source', '')).trim();
    const fit = this.get('fit');
    this.q('.ograf-LV').style.setProperty('--fit', FITS.includes(fit) ? fit : 'contain');
    this.setMediaVolume(this.get('volume', 100));
    this.q('p').textContent = this.__hint(source);
    if (source === this.__source) return;
    this.__source = source;
    if (this.__playing) this.__open();
  }

  /** What stands in place of a picture that cannot come. */
  __hint(source) {
    if (!source) return 'LIVE — pick a channel or an input of Playout';
    if (this.__isCard()) return `LIVE — ${source}`;
    return playsH264() ? '' : 'LIVE — this browser cannot play H.264';
  }

  /** A card of the Library (renderer.js `thumb`): it opens no camera. */
  __isCard() {
    return document.documentElement.classList.contains('thumb');
  }

  // ── the connection ──

  /** Connects to the source. What is on screen stays until the new one has a picture. */
  __open() {
    this.__drop();
    if (!this.__source || this.__isCard() || !playsH264()) return this.__show(null);
    const client = new WhepClient({
      target: this.__source,
      latencyMs: 0,
      onState: (state, detail) => {
        if (state === 'waiting' && detail?.reason) this.__freeze(client); // lost: it closes and connects again in a moment
        if (this.__client !== client) return;
        if (state === 'live') this.__load(client);
        else if (state === 'failed') {
          console.warn(`[ograf] live video "${client.target}": ${detail?.message}`);
          this.__again = setTimeout(() => void client.start(), AGAIN_MS);
        }
      },
    });
    this.__client = client;
    void client.start();
  }

  /** Lets go of the connection, but for the one whose picture is on screen. */
  __drop() {
    clearTimeout(this.__again);
    this.__remove(this.__coming);
    this.__coming = null;
    if (this.__client !== this.__shown?.client) void this.__client?.stop();
    this.__client = null;
  }

  /** The connection has a stream (a new one after a reconnect): it comes on with its first picture. */
  __load(client) {
    const { stream } = client;
    if (this.__coming?.srcObject === stream || this.__shown?.el.srcObject === stream) return; // its second track
    this.__remove(this.__coming);
    const el = (this.__coming = Object.assign(document.createElement('video'), { playsInline: true, volume: 0, srcObject: stream }));
    el.style.visibility = 'hidden';
    el.addEventListener('loadeddata', () => this.__coming === el && this.__show({ el, client }), { once: true });
    this.q('.ograf-LV').append(el);
    void playMedia(el);
  }

  /** A <video> goes black when its connection is closed: its last picture takes its place. */
  __freeze(client) {
    const el = this.__shown?.client === client ? this.__shown.el : null;
    if (!el?.videoWidth) return;
    const still = Object.assign(document.createElement('canvas'), { width: el.videoWidth, height: el.videoHeight });
    still.getContext('2d').drawImage(el, 0, 0);
    el.replaceWith(still);
    this.__remove(el);
    this.__shown.el = still;
    this.__mediaEl = null;
  }

  __show(next) {
    const old = this.__shown;
    this.__shown = next;
    this.__coming = null;
    this.__mediaEl = next?.el ?? null;
    if (next) {
      next.el.style.visibility = '';
      this.setMediaVolume(this.get('volume', 100));
    }
    this.__remove(old?.el);
    if (old && old.client !== next?.client) void old.client.stop();
  }

  __remove(el) {
    if (!el) return;
    el.srcObject = null;
    el.remove();
  }

  __close() {
    clearTimeout(this.__closing);
    this.__drop();
    this.__show(null);
  }

  // ── OGraf ──

  async playAction(params) {
    clearTimeout(this.__closing);
    const r = await super.playAction(params);
    if (!this.__client) this.__open();
    return r;
  }

  async stopAction(params) {
    const r = await super.stopAction(params);
    clearTimeout(this.__closing);
    this.__closing = setTimeout(() => this.__close(), FADE_MS + Math.max(0, this.__delay)); // it runs on through the fade
    return r;
  }

  async dispose() {
    this.__close();
    return super.dispose();
  }
}

export default Graphic;
