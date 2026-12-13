// ===============================================================
// liquid_glass.mjs — LIQUID GLASS (lyrics over media)
//
// A glass card that refracts the picture behind it: image or video
// fills the frame, the card bends it at the edges like a thick lens,
// and the lyrics sit on top. The refraction is a backdrop-filter SVG
// filter: a rounded-rect signed distance field (drawn to a canvas)
// is the displacement map, and feDisplacementMap samples the backdrop
// along its inward normal, strongest in a band along the rim. The
// map is regenerated only when the card's size or radius changes.
//
//   refraction  0-100  strength of the edge bend
//   dispersion  0-100  red/blue split of the refracted picture
//   blur        0-100  frosting (CSS blur after the refraction)
//   highlight   0-100  specular rim and inner glow
//   tint/tintOpacity   the glass colour over the picture
//
// The filter is defined in this shadow root and referenced by
// url(#id); the id is unique per instance (several sources can show
// the same graphic at once).
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

let nextId = 0;

const VIDEO = /\.(mp4|m4v|webm|mov|mkv|ogv)(\?|#|$)/i;
const PLACEMENTS = ['top', 'center', 'bottom'];

const CSS = `
  .lg { position: absolute; inset: 0; overflow: hidden; }
  .lg-media { position: absolute; inset: 0; overflow: hidden;
              background: radial-gradient(120% 90% at 20% 10%, #26354f 0%, #0d1320 55%, #05070c 100%); }
  .lg-media img, .lg-media video { width: 100%; height: 100%; object-fit: cover; display: block; }
  .lg-media.bc-in { animation: lgFade 500ms linear both; }
  .lg-media.bc-out { animation: lgFadeOut 400ms linear both; }
  .lg-dim { position: absolute; inset: 0; background: #000; opacity: var(--lg-dim, .15); pointer-events: none; }
  .lg-frame { position: absolute; inset: 0; display: flex; justify-content: center;
              padding: 6vh 5vw; box-sizing: border-box; }
  .lg-pos-top .lg-frame { align-items: flex-start; }
  .lg-pos-center .lg-frame { align-items: center; }
  .lg-pos-bottom .lg-frame { align-items: flex-end; }
  .lg-glass { position: relative; width: var(--lg-w, 72%); max-height: 100%;
              display: flex; box-sizing: border-box; overflow: hidden;
              border-radius: var(--lg-radius, 2.5vw); }
  .lg-glass.bc-in { animation: lgGlassIn 650ms var(--bc-ease) both; }
  .lg-glass.bc-out { animation: lgGlassOut 350ms linear both; }
  .lg-tint { position: absolute; inset: 0; border-radius: inherit; background: var(--lg-tint, #0b1220);
             opacity: var(--lg-tint-op, .3); pointer-events: none; }
  .lg-content { position: relative; z-index: 2; display: flex; flex-direction: column; gap: .7vw;
                width: 100%; min-height: 0; max-height: 100%; overflow: hidden;
                padding: 2.2vw 2.6vw; box-sizing: border-box; }
  .lg-title { font-size: calc(var(--lg-size, 3.2vw) * .46); font-weight: 700; letter-spacing: .16em;
              text-transform: uppercase; color: var(--lg-color, #fff); opacity: .75; }
  .lg-text { flex: 0 1 auto; min-height: 0; overflow: hidden; white-space: pre-line;
             font-size: var(--lg-size, 3.2vw); line-height: 1.28; color: var(--lg-color, #fff);
             text-shadow: 0 .12vw .7vw rgba(0, 0, 0, .45); }
  .lg-footer { font-size: calc(var(--lg-size, 3.2vw) * .36); color: var(--lg-color, #fff); opacity: .68; }
  .lg-title:empty, .lg-footer:empty { display: none; }
  .lg-align-left .lg-content { text-align: left; align-items: flex-start; }
  .lg-align-center .lg-content { text-align: center; align-items: center; }
  .lg-glass::before { content: ""; position: absolute; inset: 0; z-index: 3; border-radius: inherit;
    padding: max(1px, .12vw); pointer-events: none;
    background: linear-gradient(135deg,
      rgba(255,255,255,.9) 0%, rgba(255,255,255,.22) 20%, rgba(255,255,255,0) 42%,
      rgba(255,255,255,0) 60%, rgba(255,255,255,.18) 82%, rgba(255,255,255,.7) 100%);
    -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    -webkit-mask-composite: xor;
    mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    mask-composite: exclude;
    opacity: var(--lg-highlight, .6); }
  .lg-glass::after { content: ""; position: absolute; inset: 0; z-index: 3; border-radius: inherit;
    pointer-events: none;
    box-shadow: inset 0 .1vw 0 rgba(255,255,255,.4),
                inset 0 -.1vw 0 rgba(255,255,255,.12),
                inset 0 0 2vw rgba(255,255,255,.05),
                0 1vw 3vw rgba(0,0,0,.35);
    opacity: var(--lg-highlight, .6); }
  .lg-title.bc-in { animation: lgRise 600ms 60ms var(--bc-ease) both; }
  .lg-text.bc-in { animation: lgRise 650ms 120ms var(--bc-ease) both; }
  .lg-footer.bc-in { animation: lgRise 600ms 180ms var(--bc-ease) both; }
  .lg .bc-out { animation: lgFadeOut 350ms linear both; }
  @keyframes lgFade { from { opacity: 0; } to { opacity: 1; } }
  @keyframes lgFadeOut { from { opacity: 1; } to { opacity: 0; } }
  @keyframes lgGlassIn { from { opacity: 0; } to { opacity: 1; } }
  @keyframes lgGlassOut { from { opacity: 1; } to { opacity: 0; } }
  @keyframes lgRise { from { opacity: 0; transform: translateY(.9vw); } to { opacity: 1; transform: none; } }
`;

// The edge-normal map: a rounded-rect signed distance field, drawn to a
// canvas and fed to feImage (a displacement texture, not the backdrop's
// own alpha: under backdrop-filter SourceGraphic is the picture behind,
// which is opaque, so the card's shape cannot be read from it). R/G hold
// the inward normal, strongest in a band along the rim, 0.5 in the middle.
// feDisplacementMap samples the backdrop along that normal.
//
// The feImage href is written with the markup: Chrome builds the filter
// graph when it is parsed and does not reload an image set on it later,
// so a new map rebuilds the whole <svg> (same filter id, same CSS url).
const FILTER = (fid, w, h, mapUrl) => `
  <svg class="lg-svg" aria-hidden="true" focusable="false">
    <defs>
      <filter id="${fid}" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
        <feImage class="lg-map" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none"${mapUrl ? ` href="${mapUrl}"` : ''} result="map" />
        <feDisplacementMap class="lg-disp" in="SourceGraphic" in2="map" scale="0"
          xChannelSelector="R" yChannelSelector="G" result="refracted" />
        <feColorMatrix in="refracted" type="matrix"
          values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="dispR" />
        <feColorMatrix in="refracted" type="matrix"
          values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="dispG" />
        <feColorMatrix in="refracted" type="matrix"
          values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="dispB" />
        <feOffset class="lg-disp-r" in="dispR" dx="0" dy="0" result="dispRo" />
        <feOffset class="lg-disp-b" in="dispB" dx="0" dy="0" result="dispBo" />
        <feComposite in="dispG" in2="dispRo" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="disp1" />
        <feComposite in="disp1" in2="dispBo" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="composed" />
        <feMerge><feMergeNode class="lg-fout" in="refracted" /></feMerge>
      </filter>
    </defs>
  </svg>`;

const HTML = (fid) => `
  ${FILTER(fid, 10, 10, '')}
  <div class="lg lg-pos-center lg-align-center">
    <div class="lg-media" data-in="0" data-out="0"></div>
    <div class="lg-dim"></div>
    <div class="lg-frame">
      <div class="lg-glass bc-font" data-in="100" data-out="0">
        <div class="lg-tint"></div>
        <div class="lg-content">
          <div class="lg-title" data-in="200" data-out="0"></div>
          <div class="lg-text" data-in="300" data-out="0"></div>
          <div class="lg-footer" data-in="400" data-out="0"></div>
        </div>
      </div>
    </div>
  </div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    const fid = `lg-glass-${++nextId}`;
    super('liquid_glass', CSS, HTML(fid));
    this.__fid = fid;
    this.inMs = 700;
    this.outMs = 400;
    this.fadeMs = 200;
    this.__src = '';      // media source last applied
    this.__isVideo = false;
    this.__img = null;    // the <img>, when the media is an image
    this.__mapKey = '';   // size@radius the displacement map was built for
  }

  // ---- media ---------------------------------------------------------
  // One source at a time: an <img> for pictures, the tracked <video>
  // (makeMedia) for movies. Only a changed source touches the DOM.
  __setMedia(src) {
    const box = this.q('.lg-media');
    if (!box) return;
    const video = VIDEO.test(src);
    if (src === this.__src && video === this.__isVideo) return;
    this.__src = src;
    this.__isVideo = video;
    this.clearMedia();
    if (this.__img) { this.__img.remove(); this.__img = null; }
    box.innerHTML = '';
    if (!src) return;
    if (video) {
      const v = this.makeMedia('video', src, false);
      v.loop = true;
      v.muted = true;
      v.playsInline = true;
      box.appendChild(v);
      if (this.__playing) v.play().catch(() => { /* not decodable yet */ });
    } else {
      const img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.src = src;
      box.appendChild(img);
      this.__img = img;
    }
  }

  // ---- the glass filter -------------------------------------------------
  // A rounded-rect distance field as the displacement map, cached by the
  // card's pixel size and radius (the card resizes when its text does).
  __edgeMap() {
    const glass = this.q('.lg-glass');
    if (!glass) return;
    const w = Math.round(glass.clientWidth);
    const h = Math.round(glass.clientHeight);
    if (!w || !h) return; // not laid out yet; playAction tries again
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 1920;
    const rpx = this.num('radius', 2.5, 0, 10) * vw / 100;
    const key = `${w}x${h}@${Math.round(rpx)}`;
    if (key === this.__mapKey) return;
    this.__mapKey = key;

    // half resolution is plenty for a smooth map
    const cw = Math.max(8, Math.round(w / 2));
    const ch = Math.max(8, Math.round(h / 2));
    const r = Math.max(0, Math.min(Math.min(cw, ch) / 2, rpx / 2));
    const hw = cw / 2;
    const hh = ch / 2;
    const band = Math.max(8, Math.min(cw, ch) * 0.22); // the lens band, canvas px
    const cv = document.createElement('canvas');
    cv.width = cw;
    cv.height = ch;
    const g = cv.getContext('2d');
    const img = g.createImageData(cw, ch);
    for (let y = 0; y < ch; y += 1) {
      for (let x = 0; x < cw; x += 1) {
        const px = x + 0.5 - hw;
        const py = y + 0.5 - hh;
        const qx = Math.abs(px) - (hw - r);
        const qy = Math.abs(py) - (hh - r);
        const ax = Math.max(qx, 0);
        const ay = Math.max(qy, 0);
        const d = Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r; // < 0 inside
        // the inward normal, only in the band along the rim
        let nx = 0;
        let ny = 0;
        const f = d <= 0 ? Math.exp(-(d * d) / (band * band)) : 0;
        if (ax > 0 || ay > 0) {
          const len = Math.hypot(ax, ay) || 1;
          nx = -Math.sign(px) * ax / len;
          ny = -Math.sign(py) * ay / len;
        } else if (hw - Math.abs(px) < hh - Math.abs(py)) {
          nx = -Math.sign(px);
        } else {
          ny = -Math.sign(py);
        }
        const i = (y * cw + x) * 4;
        img.data[i] = Math.round(127.5 + nx * f * 127.5);      // R: x of the normal
        img.data[i + 1] = Math.round(127.5 + ny * f * 127.5);  // G: y of the normal
        img.data[i + 2] = 128;
        img.data[i + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    const url = cv.toDataURL('image/png');
    // rebuild the filter with the map in the markup (see FILTER)
    const old = this.q('.lg-svg');
    if (old) {
      old.insertAdjacentHTML('beforebegin', FILTER(this.__fid, w, h, url));
      old.remove();
      // the filter definition changed under an unchanged style: reassign so
      // the glass repaints with the new map
      if (this.__chain && glass) {
        glass.style.backdropFilter = this.__chain;
        glass.style.webkitBackdropFilter = this.__chain;
      }
    }
  }

  __filter(refraction, dispersion) {
    this.__edgeMap();
    const disp = this.q('.lg-disp');
    if (disp) disp.setAttribute('scale', String(refraction * 1.5));
    const off = Math.round(dispersion * 0.08);
    const r = this.q('.lg-disp-r');
    const b = this.q('.lg-disp-b');
    if (r) r.setAttribute('dx', String(off));
    if (b) b.setAttribute('dx', String(-off));
    const out = this.q('.lg-fout');
    if (out) out.setAttribute('in', off > 0 ? 'composed' : 'refracted');
  }

  // ---- text fitting -----------------------------------------------------
  // Long lyrics shrink until they fit the card (never below 40 %).
  fit() {
    const el = this.q('.lg-text');
    if (!el) return;
    const base = this.num('fontSize', 3.2, 1, 8);
    el.style.fontSize = '';
    if (!el.clientHeight) return;
    let scale = 1;
    while (el.scrollHeight > el.clientHeight + 1 && scale > 0.4) {
      scale -= 0.05;
      el.style.fontSize = `calc(${base}vw * ${scale.toFixed(2)})`;
    }
  }

  render() {
    const root = this.q('.lg');
    if (!root) return;
    const placement = PLACEMENTS.includes(this.str('placement', 'center')) ? this.str('placement', 'center') : 'center';
    PLACEMENTS.forEach((p) => root.classList.toggle('lg-pos-' + p, p === placement));
    const left = this.str('align', 'center') === 'left';
    root.classList.toggle('lg-align-left', left);
    root.classList.toggle('lg-align-center', !left);

    const st = root.style;
    st.setProperty('--lg-w', this.num('width', 72, 30, 96) + '%');
    st.setProperty('--lg-radius', this.num('radius', 2.5, 0, 10) + 'vw');
    st.setProperty('--lg-size', this.num('fontSize', 3.2, 1, 8) + 'vw');
    st.setProperty('--lg-color', this.str('textColor', '#ffffff'));
    st.setProperty('--lg-tint', this.str('tint', '#0b1220'));
    st.setProperty('--lg-tint-op', String(this.num('tintOpacity', 30, 0, 100) / 100));
    st.setProperty('--lg-highlight', String(this.num('highlight', 60, 0, 100) / 100));
    st.setProperty('--lg-dim', String(this.num('dim', 15, 0, 80) / 100));

    const refraction = this.num('refraction', 60, 0, 100);
    const dispersion = this.num('dispersion', 0, 0, 100);
    const blur = this.num('blur', 30, 0, 100);

    this.q('.lg-title').textContent = this.str('title', '');
    this.q('.lg-text').textContent = this.str('text', '');
    this.q('.lg-footer').textContent = this.str('footer', '');

    this.__setMedia(this.url(this.str('media', '')));
    // after the text: the card's height (and so the map's geometry) is final
    this.fit();
    this.__filter(refraction, dispersion);
    const glass = this.q('.lg-glass');
    if (glass) {
      const chain = [];
      if (refraction > 0 || dispersion > 0) chain.push(`url(#${this.__fid})`);
      if (blur > 0) chain.push(`blur(${(blur * 0.16).toFixed(2)}px)`);
      chain.push('saturate(1.15)');
      this.__chain = chain.join(' ');
      glass.style.backdropFilter = this.__chain;
      glass.style.webkitBackdropFilter = this.__chain;
    }
  }

  async playAction(params) {
    const r = await super.playAction(params);
    this.__edgeMap();
    this.fit();
    const v = this.__mediaEl;
    if (v && this.__isVideo) v.play().catch(() => { /* not decodable yet */ });
    return r;
  }

  async stopAction(params) {
    const v = this.__mediaEl;
    if (v) { try { v.pause(); } catch (e) { /* ignore */ } }
    return super.stopAction(params);
  }

  async dispose() {
    this.clearMedia();
    if (this.__img) { this.__img.remove(); this.__img = null; }
    this.__src = '';
    return super.dispose();
  }
}

export default Graphic;
