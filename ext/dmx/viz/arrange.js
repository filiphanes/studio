/**
 * The 3D view's gestures that act on the stage instead of the camera: moving and turning what is selected (Arrange),
 * aiming at a point, and the selection rectangle. Ours.
 *
 *   drag on an object       move it, with the rest of the selection when it is selected; Shift: height, Alt: 1 cm steps
 *   drag on the ring        turn the selection about its middle in steps of 15°, Alt: 1°
 *   Aim, drag on a surface  the selected fixtures point where the pointer is
 *   Ctrl or ⌘ drag          select the fixtures in a rectangle
 *
 * Each `…Drag` returns what orbit.js wants: null, or { move(x, y, event), end(cancelled) }. An object only has to have a
 * `root` (Object3D) and a `moved` flag, so fixtures and scenery go the same way. Nothing is written while the pointer
 * is down: `view.onArrange(kind, Map(id → { position?, rotation? }))` gets the result.
 */
import * as THREE from './three.js';
import { snap } from '../lib/pose.js';
import { panTiltTo } from '../lib/aim.js';

const RING_PX = 64; // radius on the screen
const RING_HIT_PX = 8;
const RING_POINTS = 48;
const TURN_STEP = 15; // degrees
const FLAT = 0.12; // a view this level sees the ring from its edge: the pointer's way across turns it
const DEG_PER_PX = 0.5;
const FAR = 200; // m: past the horizon

const UP = new THREE.Vector3(0, 0, 1);
const DOWN = new THREE.Vector3(0, 0, -1);
const deg = (v) => Math.round(THREE.MathUtils.radToDeg(v) * 10) / 10 || 0;
const place = (p) => ({ x: snap(p.x, true), y: snap(p.y, true), z: snap(p.z, true) });
const turned = (q) => {
  const e = new THREE.Euler().setFromQuaternion(q, 'XYZ');
  return { x: deg(e.x), y: deg(e.y), z: deg(e.z) };
};

export default class Arrange {
  /** `view`: the Visualizer. */
  constructor(view, accent) {
    this.view = view;
    this.scene = new THREE.Scene();
    const material = new THREE.MeshBasicMaterial({ color: accent, depthTest: false, transparent: true, opacity: 0.9, toneMapped: false });
    this.ring = new THREE.Group();
    this.ring.add(new THREE.Mesh(new THREE.TorusGeometry(1, 0.018, 6, 72), material), new THREE.Mesh(new THREE.SphereGeometry(0.07, 14, 10).translate(0, -1, 0), material));
    this.scene.add(this.ring);
    this.turning = null; // radians while the ring is dragged
  }

  /** The selected objects there are: Map(id → { root, moved }). */
  things() {
    const { kind, ids } = this.view.selection;
    const all = this.view.setOf(kind).instances;
    return new Map([...ids].filter((id) => all.has(id)).map((id) => [id, all.get(id)]));
  }

  /** Put the ring around the selection, at one size on the screen. Returns whether there is one. */
  aroundSelection() {
    const { view, ring } = this;
    if (!view.arrange || view.aiming) return false;
    const things = [...this.things().values()];
    if (!things.length) return false;
    ring.position.set(0, 0, 0);
    for (const { root } of things) ring.position.add(root.position);
    ring.position.divideScalar(things.length);
    const depth = -ring.position.clone().applyMatrix4(view.camera.matrixWorldInverse).z;
    if (depth <= view.camera.near) return false;
    ring.scale.setScalar((RING_PX * depth) / view.pixelsPerMetre);
    ring.rotation.z = this.turning ?? 0;
    return true;
  }

  render(renderer, camera) {
    if (!this.aroundSelection()) return;
    const { autoClear } = renderer;
    renderer.autoClear = false;
    renderer.render(this.scene, camera);
    renderer.autoClear = autoClear;
  }

  onRing(x, y) {
    if (!this.aroundSelection()) return false;
    const { position, scale } = this.ring;
    const p = new THREE.Vector3();
    let last = null;
    for (let i = 0; i <= RING_POINTS; i++) {
      const a = (i / RING_POINTS) * 2 * Math.PI;
      const at = this.view.toScreen(p.set(position.x + Math.cos(a) * scale.x, position.y + Math.sin(a) * scale.x, position.z));
      if (last) {
        const [dx, dy] = [at.x - last.x, at.y - last.y];
        const t = Math.min(1, Math.max(0, ((x - last.x) * dx + (y - last.y) * dy) / (dx * dx + dy * dy || 1)));
        if (Math.hypot(x - last.x - t * dx, y - last.y - t * dy) < RING_HIT_PX) return true;
      }
      last = at;
    }
    return false;
  }

  /** The gesture that starts at a point, or null: the camera's. */
  start(x, y, e) {
    const { view } = this;
    if (e.ctrlKey || e.metaKey) return this.boxDrag(x, y);
    if (view.aiming) return this.aimDrag(x, y);
    if (!view.arrange) return null;
    if (this.onRing(x, y)) return this.turnDrag(x, y);
    const hit = view.pick(x, y);
    return hit && this.moveDrag(hit, x, y);
  }

  /** Hold `things` while they are dragged, so a change of the show does not put them back. */
  hold(kind, things) {
    const { view } = this;
    view.dragged = { kind, ids: new Set(things.keys()) };
    const from = new Map([...things].map(([id, { root }]) => [id, { position: root.position.clone(), quaternion: root.quaternion.clone() }]));
    const live = (id) => view.setOf(kind).instances.get(id); // a change of the show may have made it anew
    const put = (id, position, quaternion) => {
      const thing = live(id);
      if (!thing) return;
      thing.root.position.copy(position);
      thing.root.quaternion.copy(quaternion);
      thing.moved = true;
      view.request();
    };
    return {
      from,
      put,
      /** Let go: back where they were, or `patch(root)` of each to write. */
      end: (back, patch) => {
        view.dragged = null;
        if (back) {
          for (const [id, f] of from) put(id, f.position, f.quaternion);
          return view.request();
        }
        view.onArrange(kind, new Map([...from.keys()].filter(live).map((id) => [id, patch(live(id).root)])));
      },
    };
  }

  moveDrag({ kind, id }, x, y) {
    const { view } = this;
    const own = view.selection.kind === kind && view.selection.ids.has(id);
    const things = own ? this.things() : new Map([[id, view.setOf(kind).instances.get(id)]]);
    const held = this.hold(kind, things);
    const at = held.from.get(id).position;
    const { camera } = view;
    // Under the pointer: on the floor-parallel plane it was taken at, or the upright one that faces the camera.
    const grip = view.grip({ kind, id }, x, y) ?? at;
    const level = new THREE.Plane(UP, -grip.z);
    const facing = new THREE.Vector3(camera.position.x - grip.x, camera.position.y - grip.y, 0);
    const wall = new THREE.Plane().setFromNormalAndCoplanarPoint(facing.lengthSq() > 1e-6 ? facing.normalize() : new THREE.Vector3(0, 1, 0), grip);
    const hit = (plane, px, py) => view.ray(px, py).intersectPlane(plane, new THREE.Vector3());
    const start = { level: hit(level, x, y), wall: hit(wall, x, y) };
    let moved = false;
    return {
      move: (px, py, e) => {
        const upright = e.shiftKey;
        const from = upright ? start.wall : start.level;
        const to = hit(upright ? wall : level, px, py);
        if (!to || !from || to.distanceTo(camera.position) > FAR) return;
        moved = true;
        const d = to.sub(from);
        const fine = e.altKey;
        for (const [i, { position: p, quaternion }] of held.from) held.put(i, upright ? new THREE.Vector3(p.x, p.y, snap(p.z + d.z, fine)) : new THREE.Vector3(snap(p.x + d.x, fine), snap(p.y + d.y, fine), p.z), quaternion);
      },
      end: (cancelled) => held.end(cancelled || !moved, (root) => ({ position: { x: root.position.x, y: root.position.y, z: root.position.z } })),
    };
  }

  turnDrag(x, y) {
    const { view } = this;
    const held = this.hold(view.selection.kind, this.things());
    const centre = this.ring.position.clone();
    const plane = new THREE.Plane(UP, -centre.z);
    const angle = (px, py) => {
      const p = view.ray(px, py).intersectPlane(plane, new THREE.Vector3());
      return p && p.distanceTo(view.camera.position) < FAR ? Math.atan2(p.y - centre.y, p.x - centre.x) : null;
    };
    const first = Math.abs(view.ray(x, y).direction.z) > FLAT ? angle(x, y) : null;
    const q = new THREE.Quaternion();
    return {
      move: (px, py, e) => {
        const now = first === null ? THREE.MathUtils.degToRad((px - x) * DEG_PER_PX) : angle(px, py);
        if (now === null) return;
        const step = THREE.MathUtils.degToRad(e.altKey ? 1 : TURN_STEP);
        this.turning = Math.round((now - (first ?? 0)) / step) * step;
        q.setFromAxisAngle(UP, this.turning);
        for (const [id, f] of held.from) held.put(id, f.position.clone().sub(centre).applyQuaternion(q).add(centre), q.clone().multiply(f.quaternion));
      },
      end: (cancelled) => {
        const still = !this.turning;
        this.turning = null;
        const several = held.from.size > 1;
        held.end(cancelled || still, (root) => ({ rotation: turned(root.quaternion), ...(several && { position: place(root.position) }) }));
      },
    };
  }

  boxDrag(x, y) {
    const { view } = this;
    let box = null;
    return {
      move: (px, py) => {
        box = { left: Math.min(x, px), top: Math.min(y, py), right: Math.max(x, px), bottom: Math.max(y, py) };
        view.onBox(box);
      },
      end: (cancelled) => {
        view.onBox(null);
        if (!cancelled && box) view.onBoxed(view.fixturesIn(box));
      },
    };
  }

  // ── aiming ──

  aimDrag(x, y) {
    if (!this.view.surface(x, y)) return null; // off the stage: the camera
    let aim = null;
    return {
      move: (px, py) => {
        aim ??= this.aim();
        aim.at(px, py);
      },
      end: (cancelled) => aim?.end(cancelled),
    };
  }

  /** A click with Aim on. */
  aimOnce(x, y) {
    const aim = this.aim();
    aim.at(x, y);
    aim.end(false);
  }

  /**
   * Aim the selected fixtures: { at(x, y), end(cancelled) }. A moving head goes by its pan and tilt, asked for at once
   * (`view.onAim(Map(id → { pan, tilt }))`, 0 to 1). One without them is hung another way, which is part of the rig:
   * only while Arrange is on, and written at the end.
   */
  aim() {
    const { view } = this;
    const things = view.selection.kind === 'fixture' ? this.things() : new Map();
    const heads = [...things].filter(([, f]) => f.compiled.moving);
    const fixed = new Map(view.arrange ? [...things].filter(([, f]) => !f.compiled.moving) : []);
    const held = fixed.size ? this.hold('fixture', fixed) : null;
    let moved = false;
    return {
      at: (x, y) => {
        const target = view.surface(x, y);
        if (!target) return;
        moved = true;
        const values = new Map();
        for (const [id, f] of heads) {
          const { range } = f.compiled;
          const d = target.clone().sub(f.root.position).applyQuaternion(f.root.quaternion.clone().invert());
          const to = panTiltTo([d.x, d.y, d.z], range, f.state);
          if (to) values.set(id, { ...(range.pan && { pan: to.pan / range.pan + 0.5 }), tilt: to.tilt / range.tilt + 0.5 });
        }
        if (values.size) view.onAim(values);
        for (const [id, f] of held?.from ?? []) {
          const d = target.clone().sub(f.position);
          if (d.lengthSq() < 1e-6) continue;
          const along = DOWN.clone().applyQuaternion(f.quaternion);
          held.put(id, f.position, new THREE.Quaternion().setFromUnitVectors(along, d.normalize()).multiply(f.quaternion));
        }
      },
      end: (cancelled) => held?.end(cancelled || !moved, (root) => ({ rotation: turned(root.quaternion) })),
    };
  }
}
