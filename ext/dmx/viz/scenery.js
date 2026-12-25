/**
 * The scenery of the 3D view: platforms, walls, trusses, screens and people (lib/scenery.js), lit by the beams like the
 * floor. Ours, on the instanced pools of fixtures.js.
 *
 * Shading without lamps is in the vertices (SHADE), so that a dark stage still shows its shapes. A box and a screen stop
 * the beams that land on them whole (`reach`); a beam that partly misses goes on, and lights what is behind too: there
 * are no shadows. A truss and a person stop nothing.
 */
import * as THREE from './three.js';
import { placeOf } from '../lib/scenery.js';
import { HIGHLIGHT } from './outline.js';
import { Pool, merge } from './fixtures.js';

const BAY = 0.5; // m of truss per repeat of its lattice
const MAX_BAYS = 200;
const SOLID = new Set(['box', 'screen']);
const SCREEN_ALBEDO = 0.04; // what a screen gives back of the light on it
const LANDED = 0.05; // m a beam goes on after its last ray has landed, so its own spot is not cut
const RIM = Array.from({ length: 8 }, (_, i) => [Math.cos((i * Math.PI) / 4), Math.sin((i * Math.PI) / 4)]);
const CORNER = 0.05; // and this share of the way more when it lands on several pieces: the corner may lie between two rays
const rad = THREE.MathUtils.degToRad;

// ───────────────────────── shapes: x and y centred, z from 0 to 1 ─────────────────────────

const box = (w, d, h, x, y, z) => new THREE.BoxGeometry(w, d, h).translate(x, y, z);

/** One bay: four chords along x and a diagonal on each side. */
function trussBay() {
  const T = 0.14; // chord thickness, share of the section
  const E = 0.5 - T / 2;
  const parts = [];
  for (const y of [-E, E]) for (const z of [-E, E]) parts.push(box(1, T, T, 0, y, z));
  const slope = Math.atan2(2 * E, 1);
  const length = Math.hypot(1, 2 * E);
  for (const side of [-E, E]) {
    parts.push(new THREE.BoxGeometry(length, T / 2, T / 2).rotateY(side > 0 ? slope : -slope).translate(0, side, 0));
    parts.push(new THREE.BoxGeometry(length, T / 2, T / 2).rotateZ(side > 0 ? slope : -slope).translate(0, 0, side));
  }
  return merge(parts).translate(0, 0, 0.5);
}

const FIGURE = [[0, 0], [0.32, 0], [0.34, 0.46], [0.5, 0.72], [0.44, 0.8], [0.17, 0.84], [0.15, 0.86], [0.27, 0.9], [0.28, 0.95], [0.18, 0.99], [0, 1]]; // radius, height
const SHAPES = {
  box: () => box(1, 1, 1, 0, 0, 0.5),
  screen: () => box(1, 1, 1, 0, 0, 0.5),
  truss: trussBay,
  person: () => new THREE.LatheGeometry(FIGURE.map(([r, h]) => new THREE.Vector2(r, h)), 20).rotateX(Math.PI / 2),
};
/** Brightness by the way a face looks: the top most, the back and underside least. */
const SHADE = {
  screen: (n) => (n.y < -0.5 ? 1 : 0.05), // its picture is on the audience's side
  default: (n) => 0.7 + 0.25 * n.z - 0.12 * n.y + 0.06 * n.x,
};

function shaped(shape) {
  const g = SHAPES[shape]();
  const normals = g.attributes.normal;
  const colors = new Float32Array(normals.count * 3);
  const n = new THREE.Vector3();
  for (let i = 0; i < normals.count; i++) colors.fill((SHADE[shape] ?? SHADE.default)(n.fromBufferAttribute(normals, i)), i * 3, i * 3 + 3);
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return g;
}

// ───────────────────────── one piece ─────────────────────────

const matrix = new THREE.Matrix4();
const color = new THREE.Color();
const point = new THREE.Vector3();

class Piece {
  constructor(set, record) {
    this.set = set;
    this.record = record;
    this.shape = SHAPES[record.shape] ? record.shape : 'box';
    this.solid = SOLID.has(this.shape);
    const { size } = placeOf(record);
    this.size = size;
    this.root = new THREE.Object3D();
    this.unit = new THREE.Matrix4(); // the unit box in the world
    this.inverse = new THREE.Matrix4();
    const pool = set.pool(this.shape);
    const bays = this.shape === 'truss' ? Math.min(MAX_BAYS, Math.max(1, Math.round(size.x / BAY))) : 1;
    color.set(/^#[0-9a-f]{6}$/i.test(record.color) ? record.color : '#c0c0c0');
    this.parts = Array.from({ length: bays }, (_, i) => {
      const index = pool.alloc();
      pool.setColor(index, color.r, color.g, color.b);
      return { pool, index, local: new THREE.Matrix4().makeScale(size.x / bays, size.y, size.z).setPosition(((i + 0.5) / bays - 0.5) * size.x, 0, 0) };
    });
    this.place();
  }

  get position() {
    return this.root.position;
  }

  place() {
    const { position, rotation } = placeOf(this.record);
    this.root.position.set(position.x, position.y, position.z);
    this.root.rotation.set(rad(rotation.x), rad(rotation.y), rad(rotation.z));
    this.moved = true;
  }

  update() {
    if (!this.moved) return;
    this.moved = false;
    this.root.updateMatrixWorld(true);
    for (const p of this.parts) p.pool.setMatrix(p.index, matrix.multiplyMatrices(this.root.matrixWorld, p.local));
    this.unit.makeScale(this.size.x, this.size.y, this.size.z).premultiply(this.root.matrixWorld);
    this.inverse.copy(this.unit).invert();
  }

  /**
   * How far along a ray the piece begins, in lengths of the direction, or Infinity: the unit box in its own space.
   * A ray from inside it (a fixture hung in a truss) does not hit.
   */
  hit(ox, oy, oz, dx, dy, dz) {
    this.update(); // it may have come or moved since the last frame
    const m = this.inverse.elements;
    let near = 0;
    let far = Infinity;
    for (let k = 0; k < 3; k++) {
      const o = m[k] * ox + m[k + 4] * oy + m[k + 8] * oz + m[k + 12];
      const d = m[k] * dx + m[k + 4] * dy + m[k + 8] * dz;
      const [lo, hi] = k === 2 ? UPRIGHT : CENTRED;
      if (Math.abs(d) < 1e-9) {
        if (o < lo || o > hi) return Infinity;
        continue;
      }
      const a = (lo - o) / d;
      const b = (hi - o) / d;
      near = Math.max(near, Math.min(a, b));
      far = Math.min(far, Math.max(a, b));
    }
    return near > 0 && near <= far ? near : Infinity;
  }

  /** Its corners in the world, for the camera to frame. */
  corners() {
    this.update();
    return Array.from({ length: 8 }, (_, i) => new THREE.Vector3((i & 1) - 0.5, ((i >> 1) & 1) - 0.5, i >> 2).applyMatrix4(this.unit));
  }

  dispose() {
    for (const p of this.parts) p.pool.release(p.index);
  }
}
const CENTRED = [-0.5, 0.5];
const UPRIGHT = [0, 1];

// ───────────────────────── all of them ─────────────────────────

export default class ScenerySet {
  /** `ambient`: the brightness of the unlit floor, which the lighting counts with. */
  constructor({ scene, outline, lighting, ambient }) {
    Object.assign(this, { scene, outline, lighting });
    this.instances = new Map(); // id → Piece
    this.solid = []; // those that stop beams
    this.pools = new Map(); // shape → Pool
    const material = (level) => new THREE.MeshBasicMaterial({ color: new THREE.Color(level, level, level), vertexColors: true, side: THREE.DoubleSide });
    this.materials = { lit: material(ambient), albedo: material(1), screen: material(1), screenAlbedo: material(SCREEN_ALBEDO) };
  }

  pool(shape) {
    if (!this.pools.has(shape)) {
      const { lit, albedo, screen, screenAlbedo } = this.materials;
      const [material, unlit] = shape === 'screen' ? [screen, screenAlbedo] : [lit, albedo];
      this.pools.set(shape, new Pool(this, shaped(shape), material, { outlined: true, colored: true, albedo: unlit }));
    }
    return this.pools.get(shape);
  }

  /** `records`: Map(id → record). Those in `keep` keep the place they have (they are being dragged). */
  setPieces(records, keep = null) {
    for (const [id, record] of records) {
      const old = this.instances.get(id);
      if (old?.record === record) {
        if (!keep?.has(id)) old.place();
        continue;
      }
      const piece = new Piece(this, record);
      if (old && keep?.has(id)) {
        piece.root.position.copy(old.root.position);
        piece.root.quaternion.copy(old.root.quaternion);
      }
      old?.dispose();
      this.instances.set(id, piece);
    }
    for (const [id, piece] of this.instances) {
      if (records.has(id)) continue;
      piece.dispose();
      this.instances.delete(id);
    }
    this.solid = [...this.instances.values()].filter((p) => p.solid);
  }

  /** Returns how many are highlighted. */
  setHighlight(selected, hovered) {
    let count = 0;
    for (const [id, piece] of this.instances) {
      const state = (selected.has(id) ? HIGHLIGHT.SELECTED : 0) + (id === hovered ? HIGHLIGHT.HOVERED : 0);
      if (state) count++;
      for (const p of piece.parts) p.pool.highlight.set(p.index, state);
    }
    return count;
  }

  points(ids = [...this.instances.keys()]) {
    return ids.flatMap((id) => this.instances.get(id)?.corners() ?? []);
  }

  update() {
    for (const piece of this.instances.values()) piece.update();
  }

  /** The first piece on a ray: { id, distance } or null. */
  pick({ origin: o, direction: d }) {
    let best = null;
    for (const [id, piece] of this.instances) {
      const distance = piece.hit(o.x, o.y, o.z, d.x, d.y, d.z);
      if (distance < (best?.distance ?? Infinity)) best = { id, distance };
    }
    return best;
  }

  /** How far a beam goes until all of it has landed on solid pieces: its axis and the rays of its rim. Infinity: past them. */
  reach({ origin: o, direction: d, right: r, up: u, tanHalf }) {
    if (!this.solid.length) return Infinity;
    let last = 0;
    let on = null;
    let several = false;
    for (let k = -1; k < RIM.length; k++) {
      point.copy(d);
      if (k >= 0) point.addScaledVector(r, RIM[k][0] * tanHalf).addScaledVector(u, RIM[k][1] * tanHalf);
      let first = Infinity;
      let piece = null;
      for (const p of this.solid) {
        const at = p.hit(o.x, o.y, o.z, point.x, point.y, point.z);
        if (at < first) [first, piece] = [at, p];
      }
      if (!piece) return Infinity;
      last = Math.max(last, first);
      several ||= on !== null && on !== piece;
      on = piece;
    }
    return last * (several ? 1 + CORNER : 1) + LANDED;
  }
}
