/*
 * From ASLS Studio (https://github.com/ASLS-org/studio), src/plugins/visualizer/visualizer.js at 886d4b3,
 * copyright Timé Kadel and contributors, GPL-3.0 (see LICENSE in this folder).
 * Modified for Studio Hub on 2026-12-23: rewritten as one self-contained view (no singletons, no Vue, no settings in
 * localStorage, no undo): the panel feeds it the patch, the frames and the selection, and disposes it. The floor is
 * drawn here instead of loaded, and a frame is drawn only when something asked for one (request()).
 */
import * as THREE from './three.js';
import { snap } from '../lib/pose.js';
import { AIR_SAMPLES } from './air-beams.js';
import BeamState from './beam-state.js';
import CameraMoves from './camera-moves.js';
import FixtureSet from './fixtures.js';
import Gobos from './gobos.js';
import Orbit from './orbit.js';
import Outline from './outline.js';
import { QUALITY_SETTINGS, QualityGovernor, startingLevel } from './quality.js';
import StageLighting, { QUALITY_LEVELS } from './stage-lighting.js';

export { QUALITY_SETTINGS };

const FLOOR_SIZE = 50; // m, centred on the origin
const FLOOR_TINT = new THREE.Color(0.58, 0.6, 0.64);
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
 *   setPatch(patch) (see FixtureSet)   readFrames(wire)   setSelection(ids)   setOptions({ quality, haze, exposure })
 *   resize(width, height)   home()   frame(ids)   view(axis)   viewpoint()   suspend(on)   picture(wire)   dispose()
 *
 * Callbacks: onPick(id | null, event), onHover(id | null), onMove(Map(id → position)) after a drag in `arrange` mode,
 * onImage() when a gobo has loaded.
 */
export default class Visualizer {
  constructor(canvas, { background, accent, onPick, onHover, onMove, onImage = null, home = null }) {
    Object.assign(this, { canvas, onPick, onHover, onMove });
    this.arrange = false;
    this.selected = new Set();
    this.hovered = null;
    this.dragged = null; // ids being moved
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
      onImage?.();
    });
    this.fixtures = new FixtureSet({ scene: this.scene, outline: this.outline, gobos: this.gobos });
    this.lighting = new StageLighting(this.renderer, this.scene, this.camera, this.beamState, this.gobos.uniform);
    this.buildStage();

    this.orbit = new Orbit(this.camera, canvas, {
      onChange: () => this.request(),
      onClick: (x, y, e) => this.onPick(this.pick(x, y), e),
      onHover: (x, y) => this.hover(x === null ? null : this.pick(x, y)),
      onDrag: (x, y, e) => this.startMove(x, y, e),
    });
    this.moves = new CameraMoves(this.camera, this.orbit, (ids) => this.fixtures.points(ids));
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

  setPatch(patch) {
    this.fixtures.setPatch({ ...patch, keep: this.dragged });
    this.fixtures.setHighlight(this.selected, this.hovered);
    this.request();
  }

  /** Read the universes; draws only when a fixture's value changed. */
  readFrames(wire) {
    if (this.fixtures.read(wire)) this.request();
  }

  setSelection(ids) {
    this.selected = new Set(ids);
    this.fixtures.setHighlight(this.selected, this.hovered);
    this.request();
  }

  hover(id) {
    if (id === this.hovered) return;
    this.hovered = id;
    this.fixtures.setHighlight(this.selected, id);
    this.onHover(id);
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

  frame(ids) {
    this.moves.frame(ids);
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

  // ── pointer ──

  toScreen(v) {
    v.project(this.camera);
    return { x: ((v.x + 1) / 2) * this.width, y: ((1 - v.y) / 2) * this.height, z: v.z };
  }

  /** The fixture under a point of the canvas: the nearest one within its size on screen, at least PICK_PX. */
  pick(x, y) {
    let best = null;
    let bestScore = 1;
    const v = new THREE.Vector3();
    const pixels = this.height / (2 * Math.tan(THREE.MathUtils.degToRad(FOV) / 2)); // px of 1 m at 1 m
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

  /**
   * Arrange mode: dragging a fixture moves it (with the rest of the selection when it is selected) at its height;
   * Shift moves it up and down instead, Alt places to 1 cm instead of 10. Returns the drag, or null to orbit.
   */
  startMove(x, y) {
    const id = this.arrange ? this.pick(x, y) : null;
    if (id === null) return null;
    const ids = this.selected.has(id) ? [...this.selected].filter((i) => this.fixtures.instances.has(i)) : [id];
    const from = new Map(ids.map((i) => [i, this.fixtures.instances.get(i).position.clone()]));
    const at = from.get(id);
    const level = new THREE.Plane(new THREE.Vector3(0, 0, 1), -at.z);
    const facing = new THREE.Vector3(this.camera.position.x - at.x, this.camera.position.y - at.y, 0);
    const wall = new THREE.Plane().setFromNormalAndCoplanarPoint(facing.lengthSq() > 1e-6 ? facing.normalize() : new THREE.Vector3(0, 1, 0), at);
    const hit = (plane, px, py) => this.ray(px, py).intersectPlane(plane, new THREE.Vector3());
    const start = { level: hit(level, x, y), wall: hit(wall, x, y) };
    let moved = false;
    const put = (i, p) => {
      const f = this.fixtures.instances.get(i);
      if (!f) return;
      f.root.position.copy(p);
      f.moved = true;
    };
    this.dragged = new Set(ids);
    return {
      move: (px, py, e) => {
        const kind = e.shiftKey ? 'wall' : 'level';
        const to = hit(kind === 'wall' ? wall : level, px, py);
        if (!to || !start[kind] || to.distanceTo(this.camera.position) > 200) return; // past the horizon
        const d = to.sub(start[kind]);
        moved = true;
        for (const [i, p] of from) {
          const fine = e.altKey;
          put(i, kind === 'wall' ? new THREE.Vector3(p.x, p.y, snap(p.z + d.z, fine)) : new THREE.Vector3(snap(p.x + d.x, fine), snap(p.y + d.y, fine), p.z));
        }
        this.request();
      },
      end: (cancelled) => {
        this.dragged = null;
        if (cancelled || !moved) {
          for (const [i, p] of from) put(i, p);
          this.request();
          return;
        }
        this.onMove(new Map(ids.filter((i) => this.fixtures.instances.has(i)).map((i) => {
          const p = this.fixtures.instances.get(i).position;
          return [i, { x: p.x, y: p.y, z: p.z }];
        })));
      },
    };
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
    this.beamState.begin();
    const animating = this.fixtures.update(now / 1000, this.beamState);
    this.beamState.end();
    this.lighting.render();
    // At Guides (software rendering) the outline costs more than the picture.
    if (this.fixtures.highlightCount && this.lighting.level !== QUALITY_LEVELS.GUIDES) this.outline.render(this.renderer, this.scene, this.camera);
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
