/*
 * From ASLS Studio (https://github.com/ASLS-org/studio), src/plugins/visualizer/gobos.js at 886d4b3,
 * copyright Timé Kadel and contributors, GPL-3.0 (see LICENSE in this folder).
 * Modified for Studio Hub on 2026-12-23: the texture and its image layers belong to one view (a class) instead of
 * the module, and images are named by their URL.
 */
import * as THREE from './three.js';
import { GOBO_SIZE, GOBO_LAYERS, rasterizeGobo } from './gobo-patterns.js';

/** Most gobo layers the texture array holds: built-in patterns, then fixture wheel images. */
const MAX_GOBO_LAYERS = 64;

/**
 * A wheel image as a gobo layer: luminance on black (transparent parts block the light), inverted when the image is
 * drawn dark on light (bright border). Null when it cannot be drawn.
 */
function rasterizeImage(image) {
  const canvas = document.createElement('canvas');
  canvas.width = GOBO_SIZE;
  canvas.height = GOBO_SIZE;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.fillStyle = '#000';
  context.fillRect(0, 0, GOBO_SIZE, GOBO_SIZE);
  context.drawImage(image, 0, 0, GOBO_SIZE, GOBO_SIZE);
  let data;
  try {
    ({ data } = context.getImageData(0, 0, GOBO_SIZE, GOBO_SIZE));
  } catch {
    return null; // an image of another origin
  }
  const layer = new Uint8Array(GOBO_SIZE * GOBO_SIZE);
  let border = 0;
  let borderCount = 0;
  for (let j = 0; j < GOBO_SIZE; j++) {
    for (let i = 0; i < GOBO_SIZE; i++) {
      const p = (j * GOBO_SIZE + i) * 4;
      const v = Math.round(0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2]);
      layer[j * GOBO_SIZE + i] = v;
      if (i === 0 || j === 0 || i === GOBO_SIZE - 1 || j === GOBO_SIZE - 1) {
        border += v;
        borderCount += 1;
      }
    }
  }
  if (border / borderCount > 128) for (let k = 0; k < layer.length; k++) layer[k] = 255 - layer[k];
  return layer;
}

/**
 * One view's gobo texture array: the built-in patterns, then the wheel images it was asked for.
 * `uniform.value` is replaced when an image adds a layer; `onChange` runs then.
 */
export default class Gobos {
  constructor(onChange = () => {}) {
    this.onChange = onChange;
    this.images = new Map(); // URL → layer, 0 while loading, -1 when it cannot be used
    this.data = [];
    this.uniform = { value: this.build() };
  }

  /** The mipmapped single-channel texture array. Mip levels give focus and frost blur. */
  build() {
    const layerSize = GOBO_SIZE * GOBO_SIZE;
    const depth = GOBO_LAYERS + this.data.length;
    const data = new Uint8Array(layerSize * depth);
    for (let l = 0; l < GOBO_LAYERS; l++) {
      this.patterns ??= [];
      this.patterns[l] ??= rasterizeGobo(l);
      data.set(this.patterns[l], l * layerSize);
    }
    this.data.forEach((layer, i) => data.set(layer, (GOBO_LAYERS + i) * layerSize));
    const texture = new THREE.DataArrayTexture(data, GOBO_SIZE, GOBO_SIZE, depth);
    texture.format = THREE.RedFormat;
    texture.type = THREE.UnsignedByteType;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = true;
    texture.needsUpdate = true;
    return texture;
  }

  /** The layer of a wheel image: a built-in pattern (by slot number) until it has loaded, or when it cannot be used. */
  layerOf(url, slot) {
    const builtIn = 1 + (slot % (GOBO_LAYERS - 1));
    if (!url) return builtIn;
    if (!this.images.has(url)) this.load(url);
    return this.images.get(url) > 0 ? this.images.get(url) : builtIn;
  }

  load(url) {
    this.images.set(url, 0);
    const image = new Image();
    image.addEventListener('error', () => this.images.set(url, -1), { once: true });
    image.addEventListener(
      'load',
      () => {
        const full = GOBO_LAYERS + this.data.length >= MAX_GOBO_LAYERS;
        const layer = full || this.disposed ? null : rasterizeImage(image);
        if (!layer) return this.images.set(url, -1);
        this.data.push(layer);
        this.images.set(url, GOBO_LAYERS + this.data.length - 1);
        this.uniform.value.dispose();
        this.uniform.value = this.build();
        this.onChange();
      },
      { once: true },
    );
    image.src = url;
  }

  dispose() {
    this.disposed = true;
    this.uniform.value.dispose();
  }
}
