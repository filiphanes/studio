/**
 * The 3D view's pointer and keyboard: orbit, pan and zoom around a target in a Z-up world, clicks, and drags the
 * view takes over (moving a fixture). Ours, in place of three's OrbitControls addon, which imports the bare name
 * `three` and would need an entry in the hub's import map.
 *
 *   drag, one finger        orbit          right or middle drag, Shift+drag, two fingers   pan
 *   wheel, pinch            zoom           arrows, + and −                                 orbit, zoom
 *
 *   new Orbit(camera, el, { onChange, onClick(x, y, event), onHover(x, y) | onHover(null), onDrag(x, y, event), onDragging(cancel | null) })
 *   onDrag returns null (orbit) or { move(x, y, event), end(cancelled) }; while such a drag runs, onDragging has given out
 *   what cancels it.   `onStart` runs when the operator takes over.
 */
import * as THREE from './three.js';

const CLICK_PX = 4;
const POLE = 0.001;
const KEY_STEP = 0.12;

export default class Orbit {
  constructor(camera, el, { onChange, onClick, onHover, onDrag, onDragging }) {
    Object.assign(this, { camera, el, onChange, onClick, onHover, onDrag, onDragging });
    this.onStart = () => {};
    this.target = new THREE.Vector3(0, 0, 1);
    this.minDistance = 1;
    this.maxDistance = 100;
    this.pointers = new Map(); // pointerId → { x, y }
    this.gesture = null; // { kind: 'press' | 'orbit' | 'pan' | 'pinch' | 'drag', … }
    this.offset = new THREE.Vector3();
    this.right = new THREE.Vector3();
    this.up = new THREE.Vector3();
    this.events = new AbortController();
    const on = (type, fn, opts = {}) => el.addEventListener(type, fn, { signal: this.events.signal, ...opts });
    on('pointerdown', (e) => this.down(e));
    on('pointermove', (e) => this.move(e));
    on('pointerup', (e) => this.release(e));
    on('pointercancel', (e) => this.release(e, true));
    on('pointerleave', () => this.gesture || this.onHover(null));
    on('contextmenu', (e) => e.preventDefault());
    on('keydown', (e) => this.key(e));
    on(
      'wheel',
      (e) => {
        e.preventDefault();
        this.onStart();
        const unit = e.deltaMode === 1 ? 16 : 1;
        this.zoom(Math.exp(Math.max(-120, Math.min(120, e.deltaY * unit)) * (e.ctrlKey ? 0.01 : 0.0015)));
      },
      { passive: false },
    );
  }

  dispose() {
    this.endDrag(true);
    this.events.abort();
  }

  at(e) {
    const r = this.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  down(e) {
    if (this.pointers.size >= 2) return;
    const p = this.at(e);
    this.pointers.set(e.pointerId, p);
    this.el.setPointerCapture?.(e.pointerId);
    this.onHover(null);
    if (this.pointers.size === 2) {
      if (!this.endDrag(true)) this.gesture?.drag?.end(true);
      this.onStart();
      this.gesture = { kind: 'pinch', ...this.spread() };
      return;
    }
    const drag = e.button === 0 ? this.onDrag(p.x, p.y, e) : null;
    this.gesture = { kind: 'press', start: p, drag, pan: e.button !== 0 || e.shiftKey, button: e.button };
  }

  move(e) {
    const last = this.pointers.get(e.pointerId);
    const p = this.at(e);
    if (!last) return this.onHover(p.x, p.y);
    this.pointers.set(e.pointerId, p);
    const g = this.gesture;
    if (!g) return;
    if (g.kind === 'pinch') {
      const s = this.spread();
      this.zoom(g.distance / Math.max(s.distance, 1));
      this.pan(s.x - g.x, s.y - g.y);
      Object.assign(g, s);
      return;
    }
    if (g.kind === 'press') {
      if (Math.hypot(p.x - g.start.x, p.y - g.start.y) < CLICK_PX) return;
      g.kind = g.drag ? 'drag' : g.pan ? 'pan' : 'orbit';
      if (g.drag) this.onDragging(() => this.endDrag(true));
      else this.onStart();
    }
    if (g.kind === 'drag') g.drag.move(p.x, p.y, e);
    else if (g.kind === 'pan') this.pan(p.x - last.x, p.y - last.y);
    else this.rotate(p.x - last.x, p.y - last.y);
  }

  release(e, cancelled = false) {
    if (!this.pointers.delete(e.pointerId)) return;
    if (this.endDrag(cancelled)) return;
    const g = this.gesture;
    this.gesture = null;
    if (g?.kind === 'press') {
      g.drag?.end(true);
      if (!cancelled && g.button === 0) this.onClick(g.start.x, g.start.y, e);
    }
  }

  /** End a drag that runs; returns whether there was one. */
  endDrag(cancelled) {
    const g = this.gesture;
    if (g?.kind !== 'drag') return false;
    this.gesture = null;
    this.onDragging(null);
    g.drag.end(cancelled);
    return true;
  }

  key(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const px = this.el.clientHeight * KEY_STEP;
    const act = {
      ArrowLeft: () => this.rotate(px, 0),
      ArrowRight: () => this.rotate(-px, 0),
      ArrowUp: () => this.rotate(0, px),
      ArrowDown: () => this.rotate(0, -px),
      '+': () => this.zoom(0.85),
      '=': () => this.zoom(0.85),
      '-': () => this.zoom(1 / 0.85),
    }[e.key];
    if (!act) return;
    e.preventDefault();
    e.stopPropagation();
    this.onStart();
    act();
  }

  /** The two fingers' middle and distance. */
  spread() {
    const [a, b] = [...this.pointers.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
  }

  /** Turn by a drag of dx, dy pixels: the view's height is half a turn. */
  rotate(dx, dy) {
    const k = Math.PI / Math.max(1, this.el.clientHeight);
    const o = this.offset.subVectors(this.camera.position, this.target);
    const r = o.length();
    const azimuth = Math.atan2(o.y, o.x) - dx * k;
    const polar = Math.min(Math.PI - POLE, Math.max(POLE, Math.acos(Math.min(1, Math.max(-1, o.z / r))) - dy * k));
    o.set(Math.sin(polar) * Math.cos(azimuth), Math.sin(polar) * Math.sin(azimuth), Math.cos(polar)).multiplyScalar(r);
    this.place();
  }

  /** Slide the target with the pointer: a point at the target's distance stays under it. */
  pan(dx, dy) {
    const o = this.offset.subVectors(this.camera.position, this.target);
    const k = (2 * o.length() * Math.tan((this.camera.fov * Math.PI) / 360)) / Math.max(1, this.el.clientHeight);
    this.right.setFromMatrixColumn(this.camera.matrixWorld, 0);
    this.up.setFromMatrixColumn(this.camera.matrixWorld, 1);
    this.target.addScaledVector(this.right, -dx * k).addScaledVector(this.up, dy * k);
    this.place();
  }

  zoom(factor) {
    const o = this.offset.subVectors(this.camera.position, this.target);
    o.setLength(Math.min(this.maxDistance, Math.max(this.minDistance, o.length() * factor)));
    this.place();
  }

  place() {
    this.camera.position.copy(this.target).add(this.offset);
    this.camera.lookAt(this.target);
    this.camera.updateMatrixWorld();
    this.onChange();
  }
}
