// ===============================================================
// media_youtube.mjs — MEDIA YOUTUBE (TASK 135)
//
// Operator media cue: streams a YouTube video full-frame from an
// ordinary text field (paste any watch/youtu.be/shorts/embed link or
// a bare 11-char video ID). A YouTube cue is just a template cue —
// no wire changes, no new routes, no server-side media work (TASK
// 116 policy: decoding happens in the renderer's browser context).
//
// Playback rides the YouTube IFrame Player API, loaded on demand by
// injecting the hosted loader script (idempotent; NOT vendored). The
// player host defaults to privacy-enhanced youtube-nocookie.com. If
// the API can't load (offline install, blocked network) the cue
// degrades to a placeholder card and stays operable — never throws.
//
// AUDIO ONLY keeps the real player (audio must keep flowing) but
// parks its iframe off-screen at 1x-tiny opacity instead of
// display:none — verified audio continues in Chrome and CasparCG's
// Chromium; the visible stage stays transparent either way.
//
// ===============================================================
import BaseGraphic, { toNum, truthy } from '../_runtime.mjs';

const YT_API_SRC = 'https://www.youtube.com/iframe_api';
const YT_PRIVACY_HOST = 'https://www.youtube-nocookie.com';

// ---- URL -> video ID normalisation (pure, exported for tests) ------

// Accepts watch?v=…, youtu.be/…, /shorts/…, /embed/…, /live/… URLs or
// a bare 11-char video ID; anything else degrades to '' (empty stage,
// no crash). Tolerates surrounding whitespace and extra query params.
export function normalizeYouTubeId(input) {
  const s = String(input == null ? '' : input).trim();
  if (!s) return '';
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  let m;
  if ((m = s.match(/[?&]v=([A-Za-z0-9_-]{11})/))) return m[1]; // youtube.com/watch?v=
  if ((m = s.match(/youtu\.be\/([A-Za-z0-9_-]{11})/))) return m[1];
  if ((m = s.match(/\/shorts\/([A-Za-z0-9_-]{11})/))) return m[1];
  if ((m = s.match(/\/embed\/([A-Za-z0-9_-]{11})/))) return m[1];
  if ((m = s.match(/\/live\/([A-Za-z0-9_-]{11})/))) return m[1];
  return '';
}

// ---- IFrame API loader (module-level, idempotent) -------------------
// One pending promise per page regardless of how many cues call it;
// resolves as soon as window.YT.Player materialises. A grace-period
// gate degrades offline/blocked installs instead of hanging forever
// (jsdom and firewalled renderers never fire script onload/onerror).
// YT_API_TIMEOUT (window, ms) overrides the grace period — a
// documented escape hatch, used by the offline-degrade test.

let ytApiPromise = null;

function youTubeAPI() {
  if (typeof window === 'undefined' || !window.document) {
    return Promise.reject(new Error('no window'));
  }
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    const settle = (yt, err) => { if (yt) resolve(yt); else reject(err); };
    // Chain politely over any pre-existing ready handler.
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prev === 'function') { try { prev(); } catch (e) { /* not ours */ } }
      settle(window.YT && window.YT.Player ? window.YT : null,
        new Error('YouTube IFrame API ready but no Player'));
    };
    const s = window.document.createElement('script');
    s.id = 'yt-iframe-api';
    s.src = YT_API_SRC;
    s.async = true;
    s.onerror = () => settle(null, new Error('YouTube IFrame API script failed to load'));
    (window.document.head || window.document.documentElement).appendChild(s);
    const grace = parseInt(window.YT_API_TIMEOUT, 10) || 10000;
    setTimeout(() => {
      settle(window.YT && window.YT.Player ? window.YT : null,
        new Error('YouTube IFrame API timed out (offline?)'));
    }, grace);
  }).then(
    (yt) => yt,
    (err) => { ytApiPromise = null; throw err; } // reset so a later render can retry
  );
  return ytApiPromise;
}

// ---- the graphic ----------------------------------------------------

class Graphic extends BaseGraphic {
  constructor() {
    super();
    this.type = 'media-youtube';
    this.__ytId = null;       // currently bound video ID (rebind on edit)
    this.__player = null;     // YT.Player instance (or test stub)
    this.__ytReady = false;   // onReady has fired
    this.__wantPlay = false;  // GO arrived before the player was ready
    this.__ytWrap = null;     // the parking wrapper around the player iframe
    this.__audioOnly = false;
    this.__volumeNum = 100;
    this.stage.innerHTML = `
      <style>
        .ograf-MY { position: absolute; inset: 0; display: flex; align-items: center;
                    justify-content: center; overflow: hidden; }
        .ograf-MYwrap { position: absolute; inset: 0; }
        .ograf-MYwrap iframe { width: 100%; height: 100%; border: 0; display: block; }
        /* AUDIO ONLY: keep the player alive (audio must keep flowing) but park
           the surface off-screen at a sliver of opacity — do NOT display:none,
           some engines throttle/stop hidden iframes' media pipelines. */
        .ograf-MYwrap[data-parked="1"] { position: absolute; inset: auto; left: -9999px;
                    top: -9999px; width: 320px; height: 180px;
                    opacity: .01; pointer-events: none; }
        .ograf-MYhint { color: rgba(255,255,255,.5); font: 1.2vw Arial, sans-serif;
                    text-align: center; }
      </style>
      <div class="ograf-MY"><div class="ograf-MYhint">MEDIA YOUTUBE — paste a YouTube link</div></div>`;
  }

  render(data) {
    const d = data || {};
    const box = this.q('.ograf-MY');
    if (!box) return;
    // NOTE: `d.url !== undefined` (not `||`) so clearing the field degrades
    // to the empty stage instead of clinging to the previous value.
    const raw = d.url !== undefined ? d.url : this.get('url');
    const id = normalizeYouTubeId(raw);
    this.__audioOnly = truthy(d.audioOnly !== undefined ? d.audioOnly : this.get('audioOnly'));
    this.__volumeNum = Math.min(100, Math.max(0, toNum(
      d.volume !== undefined ? d.volume : this.get('volume', 100), 100, 0)));
    if (!id) {
      this.clearYT();
      box.innerHTML = '<div class="ograf-MYhint">MEDIA YOUTUBE — paste a YouTube link</div>';
      return;
    }
    if (id !== this.__ytId) this.buildPlayer(id, box);
    else { this.ytPark(); this.ytApplyVolume(); }
  }

  // Create (or recreate) the player for a video ID.
  buildPlayer(id, box) {
    this.clearYT();
    this.__ytId = id;
    const wrap = document.createElement('div');
    wrap.className = 'ograf-MYwrap';
    box.innerHTML = '';
    box.appendChild(wrap);
    this.__ytWrap = wrap;
    const host = document.createElement('div');
    wrap.appendChild(host);
    this.ytPark();
    youTubeAPI().then((YT) => {
      // Rebound or disposed while the API was loading — bail out.
      if (this.__ytId !== id || !this.__ytWrap) return;
      const playerVars = {
        autoplay: 0, controls: 0, disablekb: 1, fs: 0, rel: 0,
        modestbranding: 1, playsinline: 1, iv_load_policy: 3,
      };
      if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
        playerVars.origin = location.origin;
      }
      this.__player = new YT.Player(host, {
        videoId: id,
        width: '100%',
        height: '100%',
        host: YT_PRIVACY_HOST,
        playerVars,
        events: {
          onReady: () => this.ytOnReady(),
        },
      });
    }).catch(() => {
      // Offline / blocked network: placeholder card, cue stays operable.
      if (this.__ytId !== id) return;
      this.__ytId = null; // un-bind so a later render of the same URL retries
      this.__ytWrap = null;
      this.__player = null;
      box.innerHTML = '<div class="ograf-MYhint">MEDIA YOUTUBE — player unavailable (YouTube not reachable from the renderer machine?)</div>';
    });
  }

  ytOnReady() {
    this.__ytReady = true;
    this.ytApplyVolume();
    if (this.__playing || this.__wantPlay) {
      this.__wantPlay = false;
      this.ytPlay();
    }
  }

  ytPark() {
    if (this.__ytWrap) this.__ytWrap.setAttribute('data-parked', this.__audioOnly ? '1' : '0');
  }

  ytApplyVolume() {
    const p = this.__player;
    if (p && typeof p.setVolume === 'function') {
      try { p.setVolume(this.__volumeNum); } catch (e) { /* not ready */ }
    }
  }

  ytPlay() {
    const p = this.__player;
    if (!p || !this.__ytReady) { this.__wantPlay = true; return; }
    if (typeof p.playVideo === 'function') { try { p.playVideo(); } catch (e) { /* ignore */ } }
  }

  ytPause() {
    const p = this.__player;
    if (p && this.__ytReady && typeof p.pauseVideo === 'function') {
      try { p.pauseVideo(); } catch (e) { /* ignore */ }
    }
    this.__wantPlay = false;
  }

  // Destroy the player and every trace of it (rebind, empty field, dispose).
  clearYT() {
    const p = this.__player;
    if (p) {
      try {
        if (typeof p.destroy === 'function') p.destroy();
        else if (typeof p.pauseVideo === 'function') p.pauseVideo();
      } catch (e) { /* ignore */ }
    }
    this.__player = null;
    this.__ytReady = false;
    this.__wantPlay = false;
    this.__ytId = null;
    this.__ytWrap = null;
    const box = this.q('.ograf-MY');
    if (box) box.innerHTML = '';
  }

  // ---- transport (mirrors the TASK 91 media family) ------------------
  // GO -> playVideo (or queue until onReady), STOP -> pauseVideo, re-GO
  // after STOP continues; the renderer's loadTheGraphic recreates the
  // instance on a fresh take, so a re-GO always replaces cleanly.

  async playAction(params) {
    const r = await super.playAction(params);
    this.ytPlay();
    return r;
  }

  async stopAction() {
    this.ytPause();
    return super.stopAction();
  }

  async dispose() {
    this.clearYT();
    return super.dispose();
  }
}

export default Graphic;
