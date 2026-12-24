/*
 * From ASLS Studio (https://github.com/ASLS-org/studio), src/plugins/visualizer/visualizer.js at 886d4b3,
 * copyright Timé Kadel and contributors, GPL-3.0 (see LICENSE in this folder).
 * Modified for Studio Hub on 2026-12-23: rewritten as one self-contained view (no singletons, no Vue, no settings in
 * localStorage, no undo): the panel feeds it the patch, the frames and the selection, and disposes it. The floor is
 * drawn here instead of loaded, and a frame is drawn only when something asked for one (request()). On 2026-12-24:
 * scenery beside the fixtures, and the gestures that act on the stage (arrange.js).
 */
import * as THREE from './three.js';
import { AIR_SAMPLES } from './air-beams.js';
import Arrange from './arrange.js';
import BeamState from './beam-state.js';
import CameraMoves from './camera-moves.js';
import FixtureSet from './fixtures.js';
import Gobos from './gobos.js';
import Orbit from './orbit.js';
import Outline from './outline.js';
import { QUALITY_SETTINGS, QualityGovernor, startingLevel } from './quality.js';
import ScenerySet from './scenery.js';
import StageLighting, { QUALITY_LEVELS } from './stage-lighting.js';

export { QUALITY_SETTINGS };

const FLOOR_SIZE = 50; // m, centred on the origin
const FLOOR_TINT = new THREE.Color(0.58, 0.6, 0.64);
const FLOOR_PLANE = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
const FLOOR_AMBIENT = 0.13; // floor brightness without beam light
const BODY_LIGHT = { key: 1.2, sky: 2, skyColor: 0xb8c4d6, groundColor: 0x3a3430 };
const FOV = 50;
const PICK_PX = 14; // a fixture this close to the pointer is hit, however small it is on screen
const IDLE_MS = 250; // a gap this long is a hidden page, not a slow frame

/** A floor of 1 m squares: scale, and something for a beam to land on. */
function floorTexture() {
  const N = 64;
  const data = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const v = x < N / 2 === y < N / 2 ? 225 : 190;
      data.set([v, v, v, 255], (y * N + x) * 4);
    }
  }
  const texture = new THREE.DataTexture(data, N, N);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(FLOOR_SIZE / 2, FLOOR_SIZE / 2);
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

/**
 * The 3D stage in a canvas. Throws when the browser has no WebGL 2.
 *
 *   setPatch({ ...patch, scenery }) (see FixtureSet, ScenerySet)   readFrames(wire)   setSelection(ids, kind)
 *   setOptions({ quality, haze, exposure })   resize(width, height)   home()   frame()   view(axis)   viewpoint()
 *   suspend(on)   picture(wire)   dispose()   setArrange(on)   setAiming(on)
 *
 * What is on the stage is a `kind`, 'fixture' or 'scenery', and an id. Scenery is only picked while Arrange is on, so
 * nobody takes hold of a platform during a show. Callbacks: onPick({ kind, id } | null, event), onHover({ kind, id } |
 * null), onArrange(kind, Map(id → { position?, rotation? })) after a drag, onAim(Map(id → { pan, tilt })) while aiming,
 * onBox({ left, top, right, bottom } | null) and onBoxed(ids) of the selection rectangle, onDragging(cancel | null) when a
 * drag of these begins and ends, onImage() when a gobo has loaded.
 */
export default class Visualizer {
  constructor(canvas, { background, accent, home = null, ...callbacks }) {
    const none = () => {};
    Object.assign(this, { canvas, onPick: none, onHover: none, onArrange: none, onAim: none, onBox: none, onBoxed: none, onDragging: none, onImage: none }, callbacks);
    this.arrange = false;
    this.aiming = false;
    this.selection = { kind: 'fixture', ids: new Set() };
    this.hovered = null; // { kind, id }
    this.dragged = null; // { kind, ids } being moved
    this.raf = 0;
    this.stats = { frames: 0, work: 0 };

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(1);
    this.renderer.toneMapping = THREE.NeutralToneMapping; // keeps hues (ACES turns saturated blue purple)
    canvas.addEventListener('webglcontextrestored', () => this.request());

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(background);
    this.camera = new THREE.PerspectiveCamera(FOV, 1, 0.05, 500);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(8, -20, 12);
    this.raycaster = new THREE.Raycaster();

    this.beamState = new BeamState();
    this.outline = new Outline();
    this.outline.setColors(accent);
    this.gobos = new Gobos(() => {
      this.fixtures.redecode();
      this.request();
      this.onImage();
    });
    this.lighting = new StageLighting(this.renderer, this.scene, this.camera, this.beamState, this.gobos.uniform);
    this.scenery = new ScenerySet({ scene: this.scene, outline: this.outline, lighting: this.lighting, ambient: FLOOR_AMBIENT });
    this.fixtures = new FixtureSet({ scene: this.scene, outline: this.outline, gobos: this.gobos, scenery: this.scenery });
    this.buildStage();

    this.gestures = new Arrange(this, accent);
    this.orbit = new Orbit(this.camera, canvas, {
      onChange: () => this.request(),
      onClick: (x, y, e) => this.click(x, y, e),
      onHover: (x, y) => this.hover(x === null ? null : this.pick(x, y), x !== null && this.gestures.onRing(x, y)),
      onDrag: (x, y, e) => this.gestures.start(x, y, e),
      onDragging: (cancel) => this.onDragging(cancel),
    });
    this.moves = new CameraMoves(this.camera, this.orbit, (ids) => this.framed(ids));
    this.moves.homeView = home;
    this.setOptions({});
  }

  buildStage() {
    const key = new THREE.DirectionalLight('white', BODY_LIGHT.key);
    key.position.set(-10, -10, 10);
    const sky = new THREE.HemisphereLight(BODY_LIGHT.skyColor, BODY_LIGHT.groundColor, BODY_LIGHT.sky);
    sky.position.set(0, 0, 1);
    // The floor is unlit: beam light is added by the lighting passes.
    const map = floorTexture();
    map.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    const material = new THREE.MeshBasicMaterial({ map });
    material.color.copy(FLOOR_TINT).multiplyScalar(FLOOR_AMBIENT);
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(FLOOR_SIZE, FLOOR_SIZE), material);
    this.lighting.addReceiver(floor, new THREE.MeshBasicMaterial({ map, color: FLOOR_TINT }));
    this.lighting.setFloor(map, FLOOR_SIZE, FLOOR_TINT);
    this.lighting.setAmbient(FLOOR_AMBIENT);
    this.scene.add(key, sky, floor);
  }

  // ── what the panel feeds it ──

  setPatch({ scenery, ...patch }) {
    const keep = (kind) => (this.dragged?.kind === kind ? this.dragged.ids : null);
    this.scenery.setPieces(scenery, keep('scenery'));
    this.lighting.everywhere = scenery.size > 0;
    this.fixtures.setPatch({ ...patch, keep: keep('fixture') });
    this.highlight();
  }

  /** Read the universes; draws only when a fixture's value changed. */
  readFrames(wire) {
    if (this.fixtures.read(wire)) this.request();
  }

  setSelection(ids, kind = 'fixture') {
    this.selection = { kind, ids: new Set(ids) };
    this.highlight();
  }

  setArrange(on) {
    this.arrange = on;
    if (!on && this.hovered?.kind === 'scenery') this.hover(null);
    this.request();
  }

  setAiming(on) {
    this.aiming = on;
    this.request();
  }

  /** The objects of a kind: `instances` is a Map(id → object with a `root` and `moved`). */
  setOf(kind) {
    return kind === 'scenery' ? this.scenery : this.fixtures;
  }

  hover(hit, ring = false) {
    this.canvas.classList.toggle('turn', ring);
    if (hit?.id === this.hovered?.id && hit?.kind === this.hovered?.kind) return;
    this.hovered = hit;
    this.onHover(hit);
    this.highlight();
  }

  highlight() {
    const { selection, hovered } = this;
    const none = new Set();
    this.highlighted = 0;
    for (const kind of ['fixture', 'scenery']) this.highlighted += this.setOf(kind).setHighlight(selection.kind === kind ? selection.ids : none, hovered?.kind === kind ? hovered.id : null);
    this.request();
  }

  setOptions({ quality = QUALITY_SETTINGS.AUTO, haze = 50, exposure = 100 }) {
    if (quality !== this.quality) this.governor = quality === QUALITY_SETTINGS.AUTO ? new QualityGovernor(startingLevel(this.renderer.getContext())) : null;
    this.quality = quality;
    this.lighting.setHaze(haze);
    this.lighting.setExposure(exposure / 100);
    this.applyQuality();
  }

  applyQuality() {
    const { governor, lighting } = this;
    lighting.level = governor ? governor.level : this.quality;
    lighting.scale = governor ? governor.scale : 1;
    lighting.airSamples = governor ? governor.airSamples : AIR_SAMPLES[0];
    lighting.guides = lighting.level === QUALITY_LEVELS.GUIDES;
    this.request();
  }

  resize(width, height) {
    if (!(width > 0 && height > 0) || (width === this.width && height === this.height)) return;
    this.width = width;
    this.height = height;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.lighting.resize();
    this.request();
  }

  // ── camera ──

  home(ms) {
    this.moves.home(ms);
    this.request();
  }

  /** Frame the selection, everything without one. */
  frame() {
    this.moves.frame([...this.selection.ids]);
    this.request();
  }

  view(axisName) {
    this.moves.view(axisName);
    this.request();
  }

  /** The camera as a Home record: { position, target } in metres. */
  viewpoint() {
    const cm = (v) => Math.round(v * 100) / 100;
    return { position: this.camera.position.toArray().map(cm), target: this.orbit.target.toArray().map(cm) };
  }

  setHome(home) {
    this.moves.homeView = home;
  }

  /** The points the camera frames: of the selection, else of the rig, else of the scenery. */
  framed(ids) {
    const own = ids?.length ? this.setOf(this.selection.kind).points(ids) : [];
    if (own.length) return own;
    const rig = this.fixtures.points();
    return rig.length ? rig : this.scenery.points();
  }

  // ── pointer ──

  click(x, y, e) {
    if (this.gestures.onRing(x, y)) return; // it was to turn, not to select nothing
    const hit = this.pick(x, y);
    if (this.aiming && hit?.kind !== 'fixture') this.gestures.aimOnce(x, y);
    else this.onPick(hit, e);
  }

  /** Pixels of 1 m at 1 m from the camera. */
  get pixelsPerMetre() {
    return this.height / (2 * Math.tan(THREE.MathUtils.degToRad(FOV) / 2));
  }

  toScreen(v) {
    v.project(this.camera);
    return { x: ((v.x + 1) / 2) * this.width, y: ((1 - v.y) / 2) * this.height, z: v.z };
  }

  /** What is under a point of the canvas: a fixture, else (while arranging) the first piece of scenery. */
  pick(x, y) {
    const fixture = this.pickFixture(x, y);
    if (fixture !== null) return { kind: 'fixture', id: fixture };
    const piece = this.arrange ? this.scenery.pick(this.ray(x, y)) : null;
    return piece && { kind: 'scenery', id: piece.id };
  }

  /** The nearest fixture within its size on screen, at least PICK_PX. */
  pickFixture(x, y) {
    let best = null;
    let bestScore = 1;
    const v = new THREE.Vector3();
    const pixels = this.pixelsPerMetre;
    for (const [id, f] of this.fixtures.instances) {
      const half = f.body.width / 2;
      const depth = v.copy(f.position).applyMatrix4(this.camera.matrixWorldInverse).z;
      if (depth > -this.camera.near) continue;
      const a = this.toScreen(v.set(-half, 0, 0).applyMatrix4(f.root.matrixWorld));
      const b = this.toScreen(v.set(half, 0, 0).applyMatrix4(f.root.matrixWorld));
      const len2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
      const t = len2 ? Math.min(1, Math.max(0, ((x - a.x) * (b.x - a.x) + (y - a.y) * (b.y - a.y)) / len2)) : 0;
      const reach = Math.max(PICK_PX, (0.25 / -depth) * pixels);
      const score = Math.hypot(x - a.x - t * (b.x - a.x), y - a.y - t * (b.y - a.y)) / reach;
      if (score < bestScore) {
        best = id;
        bestScore = score;
      }
    }
    return best;
  }

  ray(x, y) {
    this.raycaster.setFromCamera(new THREE.Vector2((x / this.width) * 2 - 1, 1 - (y / this.height) * 2), this.camera);
    return this.raycaster.ray;
  }

  /** The point of the stage under a point of the canvas: scenery or the floor, or null beside it. */
  surface(x, y) {
    const ray = this.ray(x, y);
    const piece = this.scenery.pick(ray);
    if (piece) return ray.at(piece.distance, new THREE.Vector3());
    const floor = ray.intersectPlane(FLOOR_PLANE, new THREE.Vector3());
    return floor && Math.max(Math.abs(floor.x), Math.abs(floor.y)) <= FLOOR_SIZE / 2 ? floor : null;
  }

  /** Where the pointer took hold of a piece of scenery; a fixture is held at its middle (null). */
  grip({ kind, id }, x, y) {
    if (kind !== 'scenery') return null;
    const ray = this.ray(x, y);
    const hit = this.scenery.pick(ray);
    return hit?.id === id ? ray.at(hit.distance, new THREE.Vector3()) : null;
  }

  /** The fixtures whose middle is in a rectangle of the canvas, by id. */
  fixturesIn({ left, top, right, bottom }) {
    const v = new THREE.Vector3();
    const inside = ([, f]) => {
      const p = this.toScreen(v.copy(f.position));
      return p.z < 1 && p.x >= left && p.x <= right && p.y >= top && p.y <= bottom;
    };
    return [...this.fixtures.instances].filter(inside).map(([id]) => id).sort((a, b) => a - b);
  }

  // ── drawing ──

  /** Ask for a frame. Nothing is drawn while nothing asks. */
  request() {
    if (!this.raf && !this.suspended && !this.disposed) this.raf = requestAnimationFrame((now) => this.draw(now));
  }

  suspend(on) {
    this.suspended = on;
    if (on && this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    if (!on) this.request();
  }

  /** Draw `wire` now, for a view that is suspended: the canvas holds the picture until the browser's next task. */
  picture(wire) {
    this.fixtures.read(wire);
    this.draw(10); // ms: a strobe of any speed is open
  }

  draw(now) {
    this.raf = 0;
    if (!this.width || this.renderer.getContext().isContextLost()) return;
    const started = performance.now();
    this.moves.update();
    this.camera.updateMatrixWorld();
    this.scenery.update(); // before the fixtures: it stops their beams
    this.beamState.begin();
    const animating = this.fixtures.update(now / 1000, this.beamState);
    this.beamState.end();
    this.lighting.render();
    // At Guides (software rendering) the outline costs more than the picture.
    if (this.highlighted && this.lighting.level !== QUALITY_LEVELS.GUIDES) this.outline.render(this.renderer, this.scene, this.camera);
    this.gestures.render(this.renderer, this.camera);
    const work = performance.now() - started;
    this.stats.frames++;
    this.stats.work = work;
    if (this.governor) requestAnimationFrame((next) => this.govern(next - now, work, next));
    if (animating || this.moves.moving) this.request();
  }

  /**
   * Auto quality: how long after a drawn frame the page got its next one. That says whether this view holds up the
   * page (the other panels too), whatever made it draw: the engine mirror's 30 Hz, an animation or the camera.
   */
  govern(gap, work, now) {
    if (!this.governor || this.disposed || this.suspended || gap > IDLE_MS) return;
    if (this.governor.sample(gap, work, now)) this.applyQuality();
  }

  /** Frees the GPU at once: a browser allows a page only a few WebGL contexts. */
  dispose() {
    this.disposed = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.orbit.dispose();
    this.gobos.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
