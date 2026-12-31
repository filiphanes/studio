/**
 * The browser half of WHEP: a recvonly video + audio player for a playout target.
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
 * The state names are what `view.html` shows; the client itself draws nothing. Without a `video`, whoever made the client
 * shows `client.stream` when the state becomes `live` (the OGraf graphic Live video, ograf/graphics/media/media_live.mjs).
 */
import { playMedia } from '@studio/media-play';

/** How long to wait for ICE gathering before posting the offer anyway (host candidates are usually instant). */
const GATHER_TIMEOUT_MS = 2000;
/** How long an offer POST or a session DELETE may take before it is abandoned (the retry path follows). */
const REQUEST_TIMEOUT_MS = 10_000;
/** Retry delays after a failed session or a lost connection, in ms (the last one repeats). */
const RETRY_DELAYS = [1000, 2000, 4000, 8000, 10000];

/**
 * Asks a receiver to hold `ms` of jitter buffer (0: play as soon as frames are decodable). Chromium and Safari
 * have `jitterBufferTarget` (ms); older Chromium only the `playoutDelayHint` (seconds). A browser with neither
 * keeps its adaptive default.
 */
function setJitterBuffer(receiver, ms) {
  if (!receiver || !Number.isFinite(ms)) return;
  try {
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = ms;
    else receiver.playoutDelayHint = ms / 1000;
  } catch {
    /* out of range or unsupported: the default buffer stays */
  }
}

const abortError = () => {
  const error = new Error('the WHEP request was aborted');
  error.name = 'AbortError';
  return error;
};

/** Resolves when the peer's ICE gathering is complete, after `timeout` ms, or when `signal` aborts. */
function gathered(pc, timeout = GATHER_TIMEOUT_MS, signal = null) {
  if (pc.iceGatheringState === 'complete' || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const timer = setTimeout(done, timeout);
    pc.addEventListener('icegatheringstatechange', check);
    signal?.addEventListener('abort', done, { once: true });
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
   * @param {number} [options.requestTimeoutMs] POST/DELETE timeout
   * @param {number} [options.gatherTimeoutMs] ICE gathering timeout
   * @param {number|null} [options.latencyMs] the receivers' jitter buffer target in ms (0 = lowest latency);
   *   null keeps the browser's adaptive buffer
   * @param {typeof fetch} [options.fetch] the HTTP implementation (tests)
   * @param {(config: object) => RTCPeerConnection} [options.createPeerConnection] the peer connection factory (tests)
   */
  constructor({
    target,
    video = null,
    endpoint = '/playout/whep',
    onState = null,
    retryDelays = RETRY_DELAYS,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    gatherTimeoutMs = GATHER_TIMEOUT_MS,
    latencyMs = null,
    fetch: fetchImpl = null,
    createPeerConnection = null,
  } = {}) {
    this.target = String(target ?? '').replace(/^\/+|\/+$/g, '');
    this.endpoint = String(endpoint).replace(/\/+$/, '');
    this.video = video;
    this.onState = onState;
    this.retryDelays = retryDelays;
    this.requestTimeoutMs = requestTimeoutMs;
    this.gatherTimeoutMs = gatherTimeoutMs;
    this.latencyMs = latencyMs === null || latencyMs === undefined ? null : Math.max(0, Number(latencyMs));
    this.fetchImpl = fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    this.createPeerConnection = createPeerConnection ?? ((config) => new globalThis.RTCPeerConnection(config));
    this.pc = null;
    this.location = null;
    this.state = 'stopped';
    this.attempt = 0;
    this.closed = false;
    this.retryTimer = null;
    this.stream = null;
    this.abort = null;
    // Every start/stop owns a generation: an await that resumes after either must not touch the new run.
    this.generation = 0;
  }

  /** Whether `gen` is still the live run (no stop or newer start has happened). */
  current(gen = this.generation) {
    return !this.closed && gen === this.generation;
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
    const gen = ++this.generation;
    this.abort?.abort();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    await this.loop(gen);
    return this;
  }

  /**
   * One fetch with a timeout and the run's abort signal. `track` keeps `stop()` able to abort it; the
   * teardown DELETE is deliberately untracked so stopping does not abort its own cleanup.
   */
  async request(url, init = {}, { controller = null, track = true } = {}) {
    const abort = controller ?? new AbortController();
    if (track) this.abort = abort;
    const timer = setTimeout(() => abort.abort(), this.requestTimeoutMs);
    timer?.unref?.();
    try {
      if (abort.signal.aborted) throw abortError();
      return await this.fetchImpl(url, { ...init, signal: abort.signal });
    } finally {
      clearTimeout(timer);
      if (track && this.abort === abort) this.abort = null;
    }
  }

  /** Best-effort DELETE of a session that must not be kept (a late answer, or teardown). */
  async release(location) {
    if (!location) return;
    try {
      // keepalive: a page that closes still ends its session, else the engine goes on encoding for nobody.
      await this.request(String(location), { method: 'DELETE', keepalive: true }, { track: false });
    } catch {
      /* the backend or the hub may be gone; the grace period removes the graph anyway */
    }
  }

  /** One offer/answer round. Throws on a failure that ends the session; `loop()` catches and retries. */
  async connect(gen = this.generation) {
    if (!this.current(gen)) return;
    this.setState('connecting');
    const controller = new AbortController();
    this.abort = controller;
    let pc = null;
    try {
      pc = this.createPeerConnection({ bundlePolicy: 'max-bundle' });
      this.pc = pc;
      // recvonly: the engine always sends H.264; audio is there when the target carries it.
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });
      pc.addEventListener('track', (event) => {
        if (!this.current(gen) || this.pc !== pc) return; // an old connection after a reconnect
        if (this.latencyMs !== null) setJitterBuffer(event.receiver, this.latencyMs);
        if (!this.stream) {
          this.stream = event.streams[0] ?? new MediaStream();
          if (this.video) this.video.srcObject = this.stream;
        }
        if (!event.streams[0]) this.stream.addTrack(event.track);
        if (this.video) void playMedia(this.video);
        this.setState('live');
      });
      pc.addEventListener('connectionstatechange', () => {
        if (!this.current(gen) || this.pc !== pc) return;
        if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected' || pc.connectionState === 'closed') {
          void this.reconnect(`connection ${pc.connectionState}`, gen);
        }
      });

      const offer = await pc.createOffer();
      if (!this.current(gen)) return;
      await pc.setLocalDescription(offer);
      if (!this.current(gen)) return;
      await gathered(pc, this.gatherTimeoutMs, controller.signal);
      if (!this.current(gen)) return;
      const url = `${this.endpoint}/${this.target}`;
      const response = await this.request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/sdp' },
        body: pc.localDescription.sdp,
      }, { controller });
      if (!this.current(gen)) {
        // The POST completed after stop/start: the engine may have made a session for this old run.
        await this.release(response.headers.get('location'));
        return;
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        const error = new Error(`WHEP ${response.status}: ${detail || response.statusText}`);
        error.status = response.status;
        throw error;
      }
      const location = response.headers.get('location') ?? null;
      const answer = await response.text();
      if (!this.current(gen)) {
        await this.release(location);
        return;
      }
      this.location = location;
      await pc.setRemoteDescription({ type: 'answer', sdp: answer });
      if (!this.current(gen)) return;
      this.attempt = 0;
      this.setState('waiting');
    } finally {
      if (this.abort === controller) this.abort = null;
      // A stopped run must not leave its peer connection open when stop() did not get to it first.
      if (!this.current(gen) && pc && this.pc === pc) {
        pc.close();
        this.pc = null;
      }
    }
  }

  async reconnect(reason, gen = this.generation) {
    if (!this.current(gen) || this.retryTimer) return;
    this.setState('waiting', { reason: String(reason) });
    const delay = this.retryDelays[Math.min(this.attempt, this.retryDelays.length - 1)];
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.current(gen)) void this.loop(gen);
    }, delay);
  }

  async loop(gen = this.generation) {
    if (!this.current(gen)) return;
    await this.teardown();
    if (!this.current(gen)) return;
    try {
      await this.connect(gen);
    } catch (err) {
      if (!this.current(gen)) return;
      if (err?.status === 404 || err?.status === 415) {
        // The target does not exist or the engine cannot send H.264: retrying cannot fix that.
        this.setState('failed', { message: err.message });
        this.closed = true;
        return;
      }
      await this.reconnect(err?.message ?? String(err), gen);
    }
  }

  /** Closes the peer connection and tells the backend to release the session. */
  async teardown() {
    const pc = this.pc;
    this.pc = null;
    if (pc) pc.close();
    this.stream = null;
    if (this.video?.srcObject) this.video.srcObject = null;
    const location = this.location;
    this.location = null;
    await this.release(location);
  }

  async stop() {
    this.closed = true;
    const gen = ++this.generation;
    this.abort?.abort();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    await this.teardown();
    // A restart may have begun while the session DELETE was in flight: it owns the state now.
    if (gen === this.generation) this.setState('stopped');
  }

  /** The peer connection's stats, for diagnostics and the browser test (`framesDecoded`). */
  async stats() {
    if (!this.pc) return [];
    const report = await this.pc.getStats();
    return [...report.values()];
  }
}

export default WhepClient;
