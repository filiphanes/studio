/**
 * The browser half of WHEP (GSTREAMER.md §2.5, T30): a recvonly video + audio player for a playout target.
 *
 * The client waits for ICE gathering before it posts the offer (non-trickle: the hub mount has no trickle
 * endpoint, and the engine answers with its own gathered host candidates), then plays the answer. A
 * failure or a disconnect closes the session (DELETE on its `location`) and retries with backoff; the
 * playout backend keeps the `wr` graph for 10 s after the last viewer, so a quick reconnect reuses it.
 *
 *   const client = new WhepClient({ target: 'main', video });
 *   client.onState = (state, detail) => …;  // connecting | live | waiting | failed | stopped
 *   await client.start();
 *   await client.stop();
 *
 * The state names are what `view.html` shows; the client itself draws nothing.
 */
import { playMedia } from '@studio/media-play';

/** How long to wait for ICE gathering before posting the offer anyway (host candidates are usually instant). */
const GATHER_TIMEOUT_MS = 2000;
/** Retry delays after a failed session or a lost connection, in ms (the last one repeats). */
const RETRY_DELAYS = [1000, 2000, 4000, 8000, 10000];

/** Resolves when the peer's ICE gathering is complete, or after `timeout` ms. */
function gathered(pc, timeout = GATHER_TIMEOUT_MS) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const timer = setTimeout(done, timeout);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

export class WhepClient {
  /**
   * @param {object} options
   * @param {string} options.target `<c>`, `<c>/<n>`, `<c>/<n>/next` or `input/<i>`
   * @param {HTMLVideoElement} [options.video] the element that receives the stream
   * @param {string} [options.endpoint] the mount, default `/playout/whep`
   * @param {(state: string, detail?: object) => void} [options.onState]
   * @param {number[]} [options.retryDelays]
   */
  constructor({ target, video = null, endpoint = '/playout/whep', onState = null, retryDelays = RETRY_DELAYS } = {}) {
    this.target = String(target ?? '').replace(/^\/+|\/+$/g, '');
    this.endpoint = String(endpoint).replace(/\/+$/, '');
    this.video = video;
    this.onState = onState;
    this.retryDelays = retryDelays;
    this.pc = null;
    this.location = null;
    this.state = 'stopped';
    this.attempt = 0;
    this.closed = false;
    this.retryTimer = null;
    this.stream = null;
  }

  setState(state, detail = undefined) {
    this.state = state;
    try {
      this.onState?.(state, detail);
    } catch {
      /* a view's rendering must not break the player */
    }
  }

  async start() {
    this.closed = false;
    await this.loop();
    return this;
  }

  /** One offer/answer round. Throws on a failure that ends the session; `connect()` catches and retries. */
  async connect() {
    this.setState('connecting');
    const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
    this.pc = pc;
    // recvonly: the engine always sends H.264; audio is there when the target carries it.
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    pc.addEventListener('track', (event) => {
      if (!this.stream) {
        this.stream = event.streams[0] ?? new MediaStream();
        if (this.video) this.video.srcObject = this.stream;
      }
      if (!event.streams[0]) this.stream.addTrack(event.track);
      if (this.video) void playMedia(this.video);
      this.setState('live');
    });
    pc.addEventListener('connectionstatechange', () => {
      if (this.closed || this.pc !== pc) return; // an old connection after a reconnect
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected' || pc.connectionState === 'closed') {
        void this.reconnect(`connection ${pc.connectionState}`);
      }
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await gathered(pc);
    if (this.closed) return;
    const url = `${this.endpoint}/${this.target}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp' },
      body: pc.localDescription.sdp,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const error = new Error(`WHEP ${response.status}: ${detail || response.statusText}`);
      error.status = response.status;
      throw error;
    }
    this.location = response.headers.get('location') ?? null;
    const answer = await response.text();
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    this.attempt = 0;
    this.setState('waiting');
  }

  async reconnect(reason) {
    if (this.closed || this.retryTimer) return;
    this.setState('waiting', { reason: String(reason) });
    const delay = this.retryDelays[Math.min(this.attempt, this.retryDelays.length - 1)];
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.loop();
    }, delay);
  }

  async loop() {
    if (this.closed) return;
    await this.teardown();
    if (this.closed) return;
    try {
      await this.connect();
    } catch (err) {
      if (err?.status === 404 || err?.status === 415) {
        // The target does not exist or the engine cannot send H.264: retrying cannot fix that.
        this.setState('failed', { message: err.message });
        this.closed = true;
        return;
      }
      await this.reconnect(err?.message ?? String(err));
    }
  }

  /** Closes the peer connection and tells the backend to release the session. */
  async teardown() {
    if (this.pc) {
      this.pc.close();
      this.pc = null;
    }
    this.stream = null;
    if (this.video?.srcObject) this.video.srcObject = null;
    const location = this.location;
    this.location = null;
    if (location) {
      try {
        await fetch(location, { method: 'DELETE' });
      } catch {
        /* the backend or the hub may be gone; the grace period removes the graph anyway */
      }
    }
  }

  async stop() {
    this.closed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    await this.teardown();
    this.setState('stopped');
  }

  /** The peer connection's stats, for diagnostics and the browser test (`framesDecoded`). */
  async stats() {
    if (!this.pc) return [];
    const report = await this.pc.getStats();
    return [...report.values()];
  }
}

export default WhepClient;
