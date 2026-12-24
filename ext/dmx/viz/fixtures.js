/*
 * From ASLS Studio (https://github.com/ASLS-org/studio), src/plugins/visualizer/ geometry_fixture.js,
 * fixture_shapes.js and fixture_meshes.js at 886d4b3, copyright Timé Kadel and contributors, GPL-3.0 (see LICENSE in
 * this folder).
 * Modified for Studio Hub on 2026-12-23: rewritten around our show model. Bodies are always the generated ones (no
 * GDTF meshes and no bundled .glb), built from what a fixture type's channels say (decode.js); a pose of 0,0,0 hangs
 * with the beam straight down; every pool belongs to one view and grows; lit cells are one instanced mesh for the
 * whole rig; the bytes come from the engine mirror's universes; a beam ends where scenery stops it.
 */
import * as THREE from './three.js';
import { footprintOf } from '../lib/patch-math.js';
import { LIGHT_LAYERS } from './stage-lighting.js';
import { HIGHLIGHT } from './outline.js';
import { ASSUMED, compileType, decode, newState } from './decode.js';

const LIGHT_LENGTH = 60; // m
const MAX_HALF_ANGLE = 45; // degrees
const MAX_PROJECTORS = 8; // projected beams per bar: one per cell, more cells share them
const MAX_LENS = 0.2; // m: lens radius of cells that share a beam
const FROST_BLUR = 3; // gobo blur at full frost, in mip levels
const PRISM_FACETS = 3;
const PRISM_SPREAD = 1.6; // facet offset, in half field angles
const PRISM_MIN_SPREAD = Math.tan((4 * Math.PI) / 180); // so narrow beams split
const PRISM_FACET_INTENSITY = 0.6;
const CELL_OFF = 0.04; // brightness of an unlit cell
const REFERENCE_FLUX = 5000; // lumens at light output 1
/** Light output the show does not hold, in lumens: a moving head, a single lens, all the cells of a bar or panel. */
const FLUX = { moving: 8000, can: 5000, cells: 4000 };

/** Proportions of a moving head, metres, its pivot at the origin. */
const HEAD = { base: [0.38, 0.306, 0.115], yoke: [0.428, 0.11, 0.388], head: [0.298, 0.236, 0.518], yokeCenter: 0.309, baseCenter: 0.0575, pivot: 0.49, lens: 0.258, lensRadius: 0.09 };
const CAN = { size: [0.26, 0.26, 0.34], lensRadius: 0.1 };
const BAR = { pitch: 0.055, min: 0.4, max: 2, depth: 0.09, height: 0.09, cells: 32 };
const PANEL = { pitch: 0.06, height: 0.08 };

const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const DISC = new THREE.CircleGeometry(0.5, 20);
const rad = THREE.MathUtils.degToRad;

// Scratch values (no allocation per frame)
const row = { origin: new THREE.Vector3(), direction: new THREE.Vector3(), right: new THREE.Vector3(), up: new THREE.Vector3(), tanHalf: 0, length: LIGHT_LENGTH, reach: LIGHT_LENGTH, color: new THREE.Color(), intensity: 0, radius: 0.05, power: 1, spill: false, goboLayer: 0, goboRotation: 0, blur: 0 };
const axis = new THREE.Vector3();
const right = new THREE.Vector3();
const up = new THREE.Vector3();
const point = new THREE.Vector3();
const matrix = new THREE.Matrix4();
const color = new THREE.Color();

// ───────────────────────── shapes ─────────────────────────

const box = (size, at) => new THREE.BoxGeometry(...size).translate(...at);
/** A lathed can along Z, its front at −Z: radius and height pairs, rear to front. */
const can = (profile) => new THREE.LatheGeometry(profile.map(([r, h]) => new THREE.Vector2(r, h)), 24).rotateX(Math.PI / 2);

export function merge(parts) {
  const flat = parts.map((g) => g.toNonIndexed());
  const out = new THREE.BufferGeometry();
  for (const name of ['position', 'normal']) {
    const arrays = flat.map((g) => g.attributes[name].array);
    const all = new Float32Array(arrays.reduce((n, a) => n + a.length, 0));
    let at = 0;
    for (const a of arrays) {
      all.set(a, at);
      at += a.length;
    }
    out.setAttribute(name, new THREE.BufferAttribute(all, 3));
  }
  return out;
}

const ARM = 0.18; // yoke arm thickness, share of the box
/** Body shapes, each filling the unit box centred on the origin. */
const SHAPES = {
  box: () => new THREE.BoxGeometry(1, 1, 1),
  // Rounded rear, body, a wider front bezel
  can: () => can([[0, 0.5], [0.3, 0.5], [0.4, 0.42], [0.42, -0.36], [0.5, -0.4], [0.5, -0.5], [0.44, -0.5], [0.44, -0.47], [0, -0.47]]),
  // Crossbar on top, arms down
  yoke: () => merge([box([1, 1, ARM], [0, 0, 0.5 - ARM / 2]), box([ARM, 1, 1], [-0.5 + ARM / 2, 0, 0]), box([ARM, 1, 1], [0.5 - ARM / 2, 0, 0])]),
  head: () => can([[0, 0.5], [0.4, 0.5], [0.5, 0.3], [0.5, -0.5], [0, -0.5]]),
};

/** What a compiled type looks like: { pieces: [{ shape, size, z, on }], cells: [{ x, y, z, radius }], clusters, width }. */
export function bodyOf(compiled) {
  const n = compiled.cells.length;
  const grid = (cols, pitch, z) => compiled.cells.map((_, i) => ({ x: ((i % cols) - (cols - 1) / 2) * pitch, y: ((Math.ceil(n / cols) - 1) / 2 - Math.floor(i / cols)) * pitch, z, radius: pitch * 0.4 }));
  const together = [compiled.cells.map((_, i) => i)];
  const lumens = FLUX.cells / n;
  if (compiled.moving) {
    const cols = Math.ceil(Math.sqrt(n));
    return {
      pieces: [
        { shape: 'box', size: HEAD.base, z: HEAD.pivot - HEAD.baseCenter, on: 'root' },
        { shape: 'yoke', size: HEAD.yoke, z: HEAD.pivot - HEAD.yokeCenter, on: 'pan' },
        { shape: 'head', size: HEAD.head, z: 0, on: 'tilt' },
      ],
      cells: n === 1 ? [{ x: 0, y: 0, z: -HEAD.lens - 0.004, radius: HEAD.lensRadius }] : grid(cols, 0.2 / cols, -HEAD.lens - 0.004),
      clusters: together,
      width: HEAD.yoke[0],
      flux: FLUX.moving / n,
    };
  }
  if (n === 1) {
    return { pieces: [{ shape: 'can', size: CAN.size, z: 0, on: 'root' }], cells: [{ x: 0, y: 0, z: -CAN.size[2] / 2 - 0.004, radius: CAN.lensRadius }], clusters: together, width: CAN.size[0], flux: FLUX.can };
  }
  if (n <= BAR.cells) {
    const width = Math.min(BAR.max, Math.max(BAR.min, n * BAR.pitch));
    const k = Math.min(MAX_PROJECTORS, n);
    const clusters = Array.from({ length: k }, (_, c) => together[0].slice(Math.floor((c * n) / k), Math.floor(((c + 1) * n) / k)));
    return {
      pieces: [{ shape: 'box', size: [width, BAR.depth, BAR.height], z: 0, on: 'root' }],
      cells: compiled.cells.map((_, i) => ({ x: ((i + 0.5) / n - 0.5) * width, y: 0, z: -BAR.height / 2 - 0.004, radius: Math.min(BAR.depth * 0.4, (width / n) * 0.4) })),
      clusters,
      width,
      flux: lumens,
    };
  }
  const cols = Math.ceil(Math.sqrt(n));
  const side = cols * PANEL.pitch;
  return { pieces: [{ shape: 'box', size: [side, side, PANEL.height], z: 0, on: 'root' }], cells: grid(cols, PANEL.pitch, -PANEL.height / 2 - 0.004), clusters: together, width: side, flux: lumens };
}

// ───────────────────────── pools ─────────────────────────

/**
 * One instanced mesh for every piece of a shape in the rig (one draw), doubled when it is full. `set` has the `scene`,
 * the `outline` and, for pieces that beams light (`albedo`: their unlit material), the `lighting`.
 */
export class Pool {
  constructor(set, geometry, material, { outlined = false, colored = false, albedo = null } = {}) {
    Object.assign(this, { set, source: geometry, material, outlined, colored, albedo });
    this.capacity = 64;
    this.free = [];
    this.used = 0;
    this.build();
  }

  build() {
    this.geometry = new THREE.InstancedBufferGeometry();
    THREE.BufferGeometry.prototype.copy.call(this.geometry, this.source);
    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, this.capacity);
    this.mesh.count = this.used;
    this.mesh.frustumCulled = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    if (this.colored) this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3).setUsage(THREE.DynamicDrawUsage);
    if (this.albedo) this.set.lighting.addReceiver(this.mesh, this.albedo);
    if (this.outlined) {
      if (!this.albedo) this.mesh.layers.enable(LIGHT_LAYERS.OCCLUDER);
      this.highlight = this.set.outline.attach(this.mesh, this.capacity);
      this.highlight.setCount(this.used);
    }
    this.set.scene.add(this.mesh);
  }

  teardown() {
    this.set.scene.remove(this.mesh);
    if (this.albedo) this.set.lighting.removeReceiver(this.mesh);
    this.highlight?.dispose();
    this.mesh.dispose();
    this.geometry.dispose();
  }

  grow() {
    const matrices = this.mesh.instanceMatrix.array;
    const colors = this.mesh.instanceColor?.array;
    const highlights = this.highlight?.attribute.array;
    this.teardown();
    this.capacity *= 2;
    this.build();
    this.mesh.instanceMatrix.array.set(matrices);
    if (colors) this.mesh.instanceColor.array.set(colors);
    if (highlights) this.highlight.attribute.array.set(highlights);
  }

  alloc() {
    if (this.free.length) return this.free.pop();
    if (this.used >= this.capacity) this.grow();
    this.used += 1;
    this.mesh.count = this.used;
    this.highlight?.setCount(this.used);
    return this.used - 1;
  }

  release(index) {
    this.setMatrix(index, ZERO);
    this.highlight?.set(index, HIGHLIGHT.NONE);
    this.free.push(index);
  }

  setMatrix(index, m) {
    m.toArray(this.mesh.instanceMatrix.array, index * 16);
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  setColor(index, r, g, b) {
    const a = this.mesh.instanceColor.array;
    a[index * 3] = r;
    a[index * 3 + 1] = g;
    a[index * 3 + 2] = b;
    this.mesh.instanceColor.needsUpdate = true;
  }
}

// ───────────────────────── one fixture ─────────────────────────

class StageFixture {
  constructor(set, compiled, footprint) {
    this.set = set;
    this.compiled = compiled;
    this.bytes = new Uint8Array(footprint);
    this.state = newState(compiled);
    this.body = bodyOf(compiled);
    this.root = new THREE.Object3D();
    this.pan = new THREE.Object3D();
    this.tilt = new THREE.Object3D();
    this.root.add(this.pan);
    this.pan.add(this.tilt);
    this.position = this.root.position;
    this.highlighted = 0;
    this.pieces = this.body.pieces.map((p) => {
      const pool = set.pool(p.shape);
      const local = new THREE.Matrix4().makeScale(...p.size).setPosition(0, 0, p.z);
      return { on: this[p.on], local, pool, index: pool.alloc() };
    });
    this.cells = this.body.cells.map((c) => {
      const d = c.radius * 2;
      return { ...c, local: new THREE.Matrix4().makeScale(d, d, 1).setPosition(c.x, c.y, c.z), world: new THREE.Matrix4(), index: set.cells.alloc() };
    });
    this.dirty = true; // its bytes changed
    this.moved = true; // its pose did
  }

  dispose() {
    for (const p of this.pieces) p.pool.release(p.index);
    for (const c of this.cells) this.set.cells.release(c.index);
  }

  setPose({ position, rotation }) {
    this.root.position.set(position.x, position.y, position.z);
    this.root.rotation.set(rad(rotation.x), rad(rotation.y), rad(rotation.z));
    this.moved = true;
  }

  setHighlight(state) {
    if (state === this.highlighted) return;
    this.highlighted = state;
    for (const p of this.pieces) p.pool.highlight.set(p.index, state);
  }

  /** Whether the picture changes without a new DMX value. */
  get animating() {
    return this.state.cells.some((c) => c.strobe > 0 && c.intensity > 0);
  }

  update(t, beamState) {
    if (this.dirty) {
      const { pan, tilt } = this.state;
      decode(this.compiled, this.bytes, this.state, this.slotLayer);
      if (pan !== this.state.pan || tilt !== this.state.tilt) this.moved = true;
    }
    if (this.moved) {
      this.pan.rotation.z = rad(this.state.pan);
      this.tilt.rotation.x = rad(this.state.tilt);
      this.root.updateMatrixWorld(true);
      for (const p of this.pieces) p.pool.setMatrix(p.index, matrix.multiplyMatrices(p.on.matrixWorld, p.local));
      const carrier = this.compiled.moving ? this.tilt : this.root;
      for (const c of this.cells) {
        c.world.multiplyMatrices(carrier.matrixWorld, c.local);
        this.set.cells.setMatrix(c.index, c.world);
      }
      this.carrier = carrier;
    }
    for (let i = 0; i < this.cells.length; i++) {
      const s = this.state.cells[i];
      const open = !(s.strobe > 0) || Math.sin(2 * Math.PI * s.strobe * t) > 0;
      if (!this.dirty && open === s.open) continue;
      s.open = open;
      const k = open ? s.intensity : 0;
      this.set.cells.setColor(this.cells[i].index, CELL_OFF + s.color[0] * k, CELL_OFF + s.color[1] * k, CELL_OFF + s.color[2] * k);
    }
    this.dirty = false;
    this.moved = false;
    for (const members of this.body.clusters) this.writeRow(beamState, members);
  }

  /** One beam for a cluster of cells: their light together, from a lens as large as their area. */
  writeRow(beamState, members) {
    const n = members.length;
    let intensity = 0;
    let field = 0;
    let radius = 0;
    row.origin.set(0, 0, 0);
    color.setRGB(0, 0, 0);
    for (const i of members) {
      const s = this.state.cells[i];
      const e = this.cells[i].world.elements;
      row.origin.add(point.set(e[12], e[13], e[14]));
      const k = s.open ? s.intensity * Math.max(s.color[0], s.color[1], s.color[2]) : 0;
      intensity += k;
      if (k > 0) {
        const peak = Math.max(s.color[0], s.color[1], s.color[2]);
        color.r += (s.color[0] / peak) * k;
        color.g += (s.color[1] / peak) * k;
        color.b += (s.color[2] / peak) * k;
      }
      field += (s.zoom ?? (this.cells.length > 1 && !this.compiled.moving ? ASSUMED.pixelBeam : ASSUMED.beam)) * s.iris;
      radius = Math.max(radius, this.cells[i].radius);
    }
    if (intensity <= 0) return;
    const lead = this.state.cells[members[0]];
    const m = this.carrier.matrixWorld.elements;
    row.origin.multiplyScalar(1 / n);
    axis.set(-m[8], -m[9], -m[10]).normalize();
    right.set(m[0], m[1], m[2]).normalize();
    up.crossVectors(axis, right);
    row.color.copy(color).multiplyScalar(1 / intensity);
    row.intensity = intensity / n;
    row.power = Math.min(Math.max((this.body.flux * n) / REFERENCE_FLUX, 0.02), 20);
    row.radius = Math.min(radius * Math.sqrt(n), MAX_LENS);
    row.tanHalf = Math.tan(rad(Math.min(Math.max(field / n, 0.5) / 2, MAX_HALF_ANGLE)));
    row.goboLayer = lead.gobo;
    row.goboRotation = lead.goboAngle;
    row.blur = lead.frost * FROST_BLUR;
    if (!lead.prism) {
      row.direction.copy(axis);
      row.right.copy(right);
      row.up.copy(up);
      this.set.send(beamState, row);
      return;
    }
    const spread = Math.max(row.tanHalf * PRISM_SPREAD, PRISM_MIN_SPREAD);
    row.intensity *= PRISM_FACET_INTENSITY;
    for (let k = 0; k < PRISM_FACETS; k++) {
      const a = (k / PRISM_FACETS) * 2 * Math.PI;
      row.direction.copy(axis).addScaledVector(right, Math.cos(a) * spread).addScaledVector(up, Math.sin(a) * spread).normalize();
      row.up.copy(up).addScaledVector(row.direction, -up.dot(row.direction)).normalize();
      row.right.crossVectors(row.up, row.direction);
      this.set.send(beamState, row);
    }
  }
}

// ───────────────────────── the rig ─────────────────────────

/** Every patched fixture of one view, fed from universes. */
export default class FixtureSet {
  /** `scenery.reach(row)`: how far a beam gets (viz/scenery.js). */
  constructor({ scene, outline, gobos, scenery }) {
    Object.assign(this, { scene, outline, gobos, scenery });
    this.instances = new Map(); // fixture id → StageFixture
    this.pools = new Map(); // shape → Pool
    this.types = new Map(); // fixture-type id → { record, compiled, footprint }
    this.segments = new Map(); // universe → [{ instance, from, n, at }] (0-based slots of the frame, offset in the fixture)
    this.bodyMaterial = new THREE.MeshStandardMaterial({ color: 0x55585e, roughness: 0.45, metalness: 0.15, side: THREE.DoubleSide });
    this.cells = new Pool(this, DISC, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), { colored: true });
  }

  pool(shape) {
    if (!this.pools.has(shape)) this.pools.set(shape, new Pool(this, SHAPES[shape](), this.bodyMaterial, { outlined: true }));
    return this.pools.get(shape);
  }

  /**
   * The patch: `fixtures` are records with ids, `types` Map(id → record), `poses` from lib/pose.js, `nameOf(channel
   * type id)`, `imageUrl(ref)`. `retype` when a channel type or fixture type changed. Fixtures in `keep` keep the pose
   * they have (they are being dragged).
   */
  setPatch({ fixtures, types, poses, nameOf, imageUrl, retype = false, keep = null }) {
    if (retype) this.types.clear();
    const seen = new Set();
    this.segments.clear();
    for (const f of fixtures) {
      const record = types.get(f.fixtureType);
      if (!record) continue;
      let type = this.types.get(f.fixtureType);
      if (type?.record !== record) {
        type = { record, compiled: compileType(record, nameOf), footprint: footprintOf(record) };
        this.types.set(f.fixtureType, type);
      }
      seen.add(f.id);
      let instance = this.instances.get(f.id);
      if (instance?.compiled !== type.compiled) {
        const highlight = instance?.highlighted ?? 0;
        instance?.dispose();
        instance = new StageFixture(this, type.compiled, type.footprint);
        instance.slotLayer = (slot, i) => this.gobos.layerOf(imageUrl(slot?.image), i);
        this.instances.set(f.id, instance);
        instance.setPose(poses.get(f.id));
        instance.setHighlight(highlight);
      } else if (!keep?.has(f.id)) instance.setPose(poses.get(f.id));
      // Channels past 512 are the next universe's, as the engine patches them (dmx_show.c).
      let at = 0;
      let start = (f.universe - 1) * 512 + f.address - 1;
      while (at < type.footprint) {
        const from = start % 512;
        const n = Math.min(512 - from, type.footprint - at);
        const u = Math.floor(start / 512) + 1;
        if (!this.segments.has(u)) this.segments.set(u, []);
        this.segments.get(u).push({ instance, from, n, at });
        at += n;
        start += n;
      }
    }
    for (const [id, instance] of this.instances) {
      if (seen.has(id)) continue;
      instance.dispose();
      this.instances.delete(id);
    }
  }

  /** Take the universes' current frames. `wire(universe)` → Uint8Array(512) or null. Returns whether a value changed. */
  read(wire) {
    let changed = false;
    for (const [universe, segments] of this.segments) {
      const frame = wire(universe); // a view of one shared buffer: used before the next universe is read
      if (!frame) continue;
      for (const { instance, from, n, at } of segments) {
        const { bytes } = instance;
        for (let i = 0; i < n; i++) {
          if (bytes[at + i] === frame[from + i]) continue;
          bytes[at + i] = frame[from + i];
          instance.dirty = true;
          changed = true;
        }
      }
    }
    return changed;
  }

  send(beamState, beam) {
    beam.reach = this.scenery.reach(beam);
    beamState.push(beam);
  }

  /** A wheel image arrived: every gobo layer is looked up again. */
  redecode() {
    for (const f of this.instances.values()) f.dirty = true;
  }

  /** Returns how many are highlighted. */
  setHighlight(selected, hovered) {
    let count = 0;
    for (const [id, f] of this.instances) {
      const state = (selected.has(id) ? HIGHLIGHT.SELECTED : 0) + (id === hovered ? HIGHLIGHT.HOVERED : 0);
      if (state) count++;
      f.setHighlight(state);
    }
    return count;
  }

  points(ids) {
    const some = ids?.length ? ids.map((id) => this.instances.get(id)).filter(Boolean) : [...this.instances.values()];
    return some.map((f) => f.position);
  }

  /** Write every beam of the frame (between beamState.begin and end). Returns whether something animates by itself. */
  update(t, beamState) {
    let animating = false;
    for (const f of this.instances.values()) {
      f.update(t, beamState);
      animating ||= f.animating;
    }
    return animating;
  }
}
