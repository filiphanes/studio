// ===============================================================
// _paper.mjs — Paper Shaders base for the paper-shaders graphics.
//
// Every graphic in this collection is one Paper Shader: the shader's
// fragment shader and parameter metadata come from _specs.mjs (generated
// from ../web-overlays/static/shaders), while OGraf owns positioning and
// the source transform. Shader "sizing" is baked in here and is deliberately
// not exposed as data fields, so it cannot fight the OGraf transform.
// ===============================================================
import BaseGraphic from '../graphics/_runtime.mjs';
import {
  ShaderMount,
  ShaderFitOptions,
  getShaderColorFromString,
  getShaderNoiseTexture,
} from './vendor/@paper-design/shaders/0.0.77/index.js';
import { PAPER_SHADERS } from './_specs.mjs';

const MAX_RENDER_PIXELS = 1920 * 1080 * 4; // ~8.3 MP, the library's default cap
const SIZING_KEYS = ['scale', 'rotation', 'originX', 'originY', 'offsetX', 'offsetY', 'worldWidth', 'worldHeight'];

// One shared noise texture and one cached image per URL, exactly like the
// standalone shader app: a texture is reused by every instance and thumbnail.
let noise;
let noiseReady;
function noiseImage() {
  if (!noise) noise = getShaderNoiseTexture();
  return noise;
}
function ensureNoise() {
  if (noiseReady) return noiseReady;
  const img = noiseImage();
  noiseReady = img.complete && img.naturalWidth
    ? Promise.resolve()
    : new Promise((resolve) => { img.onload = resolve; img.onerror = resolve; });
  return noiseReady;
}

const images = new Map(); // url -> { img, ready }
const EMPTY_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
function imageFor(url) {
  const entry = images.get(url || EMPTY_IMAGE);
  return entry && entry.img.complete && entry.img.naturalWidth ? entry.img : null;
}
function ensureImage(url) {
  if (!url) return Promise.resolve();
  let entry = images.get(url);
  if (!entry) {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = url;
    entry = { img, ready: new Promise((resolve) => { img.onload = resolve; img.onerror = resolve; }) };
    images.set(url, entry);
  }
  return entry.ready;
}

/** The colours field is one colour per line or comma-separated, so a look is one string. */
function parseColors(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value ?? '')
    .split(/[,\s]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

const numberOr = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * Build the Web Component class for one Paper Shader. The graphic module in a
 * shader package is a three-line `paperGraphic("<id>")` export.
 */
export function paperGraphic(shaderId) {
  const def = PAPER_SHADERS[shaderId];
  if (!def) throw new Error(`Unknown Paper Shader "${shaderId}"`);

  return class PaperShaderGraphic extends BaseGraphic {
    constructor() {
      super();
      this.type = 'paper-shader';
      this.stage.innerHTML = `
        <style>
          :host { display: block; width: 100%; height: 100%; }
          .paper-shader { position: absolute; inset: 0; overflow: hidden; isolation: isolate; }
          /* ShaderMount's own style lives in the light DOM head; a shadow root needs its own
             canvas rule, otherwise the canvas keeps its backing-store size and is clipped. */
          .paper-shader canvas { position: absolute; inset: 0; display: block; width: 100%; height: 100%; z-index: -1; contain: strict; }
        </style>
        <div class="paper-shader"></div>`;
      this.__paperHost = this.q('.paper-shader');
      this.__paperMount = null;
      this.__paperToken = 0;
    }

    // These are full-frame backgrounds: the theme's position margins would leave a transparent
    // strip around the shader, so the stage always fills its box.
    applyPosition() {
      super.applyPosition();
      if (!this.stage) return;
      this.stage.style.margin = '0';
      this.stage.style.width = '100%';
      this.stage.style.height = '100%';
    }

    async load(params) {
      const result = await super.load(params);
      await this.__paperSync();
      return result;
    }

    async updateAction(params) {
      const result = await super.updateAction(params);
      await this.__paperSync();
      return result;
    }

    async playAction(params) {
      const result = await super.playAction(params);
      this.__paperMount?.setSpeed(this.__paperSpeed());
      return result;
    }

    async stopAction(params) {
      const result = await super.stopAction(params);
      this.__paperMount?.setSpeed(0); // hidden sources should not burn GPU frames
      return result;
    }

    async dispose() {
      this.__paperToken++;
      if (this.__paperMount) {
        try { this.__paperMount.dispose(); } catch { /* already gone */ }
        this.__paperMount = null;
      }
      return super.dispose();
    }

    render() {
      this.__paperSync().catch((err) => console.error('[paper-shaders] render failed:', err));
    }

    __paperSpeed() {
      return Math.max(0, Math.min(15, numberOr(this.__data?.speed, 1)));
    }

    __paperUniforms(data) {
      const uniforms = {};
      for (const param of def.params) {
        const raw = data[param.key] === undefined || data[param.key] === null ? param.def : data[param.key];
        if (param.type === 'colors') {
          const colors = parseColors(raw);
          uniforms.u_colors = colors.map(getShaderColorFromString);
          uniforms.u_colorsCount = colors.length;
        } else if (param.type === 'color') {
          uniforms[`u_${param.key}`] = getShaderColorFromString(String(raw || param.def));
        } else if (param.type === 'select') {
          uniforms[`u_${param.key}`] = typeof raw === 'number'
            ? raw
            : (param.enum[raw] ?? param.enum[param.def] ?? 0);
        } else if (param.type === 'image') {
          const img = imageFor(String(raw ?? '').trim() || EMPTY_IMAGE);
          if (img) uniforms.u_image = img;
        } else if (param.type === 'boolean') {
          uniforms[`u_${param.uniform || param.key}`] = raw === true || raw === 1 || raw === 'true';
        } else {
          uniforms[`u_${param.uniform || param.key}`] = numberOr(raw, param.def);
        }
      }
      if (def.noise) uniforms.u_noiseTexture = noiseImage();
      uniforms.u_fit = ShaderFitOptions[def.sizing.fit] ?? 0;
      for (const key of SIZING_KEYS) uniforms[`u_${key}`] = def.sizing[key];
      return uniforms;
    }

    async __paperSync() {
      const token = ++this.__paperToken;
      const data = this.__data ?? {};

      if (def.noise) await ensureNoise();
      if (def.image) await ensureImage(String(data.image ?? '').trim() || EMPTY_IMAGE);
      if (token !== this.__paperToken || !this.__paperHost?.isConnected) return;

      const uniforms = this.__paperUniforms(data);
      if (!this.__paperMount) {
        try {
          this.__paperMount = new ShaderMount(
            this.__paperHost,
            def.frag,
            uniforms,
            /* glAttrs */ {},
            /* speed */ this.__playing ? this.__paperSpeed() : 0,
            /* frame */ 0,
            /* minPixelRatio */ 2,
            /* maxPixelCount */ MAX_RENDER_PIXELS,
            /* mipmaps */ def.mipmaps || [],
          );
          // ShaderMount draws on resize; force a frame for speed-0 shaders too.
          this.__paperMount.setFrame(0);
        } catch (err) {
          console.error('[paper-shaders] mount failed:', err);
          this.__paperMount = null;
          return;
        }
      } else {
        this.__paperMount.setUniforms(uniforms);
        this.__paperMount.setSpeed(this.__playing ? this.__paperSpeed() : 0);
      }
    }
  };
}
