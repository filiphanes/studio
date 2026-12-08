/**
 * The browser's WASM copy of the DMX engine (`lib/show.wasm`, the same C code as dmx-host, built with
 * engine/build_wasm.sh). Panels render live DMX from it instead of receiving 512-channel frames: the show is
 * replayed into it from the KV records (model.js toMirrorManifest), compiled, and ticked locally.
 *
 *   const m = await new WasmMirror().init(url)   or   await new WasmMirror().load(bytes)   (Node tests)
 *   m.build(manifest) → compiled?   m.readError()
 *   live: grandMaster(v) groupMaster(id, v) cuelistLevel(id, v) cuelistGoto(id, cue) cuelistSnap(id, cue)
 *         cuelistOff(id) effectSize(id, v) speedMasterBpm(id, bpm) programmerSet(f, s, ct, v)
 *         programmerRelease(f, s, ct) programmerClear()
 *   m.tick(deltaUs)   m.wire(universe) → Uint8Array(512) view (consume before the next wire() call)
 *   m.groupFixtureIds(group)
 *
 * The engine is deterministic and time-based (no wall clock inside): the caller advances it by the elapsed hub
 * time, so one large step equals many small ones. The manifest carries ints for every enum (the C enums in
 * engine/src/dmx_show.h) and 0/1 for booleans.
 */

const WASI = {
  args_get: () => 0,
  args_sizes_get: () => 0,
  proc_exit() {
    throw new Error('proc_exit');
  },
};

/** A single step never exceeds this (the wasm takes a uint32 of µs). */
export const MAX_TICK_US = 60_000_000;

export class WasmMirror {
  constructor() {
    this.m = null;
    this.built = false;
    this.manifest = null;
    this._views = new Map(); // universe → { p, buffer, view }
  }

  get ready() {
    return !!this.m;
  }

  async init(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`show.wasm: HTTP ${res.status}`);
    return this.load(await res.arrayBuffer());
  }

  async load(bytes) {
    const { instance } = await WebAssembly.instantiate(bytes, { wasi_snapshot_preview1: WASI });
    this.m = instance.exports;
    return this;
  }

  /** The engine's last error (a failed compile), '' when none. */
  readError() {
    if (!this.m) return '';
    const p = this.m.wasm_show_error();
    if (!p) return '';
    const mem = new Uint8Array(this.m.memory.buffer);
    let end = p;
    while (end < mem.length && mem[end] !== 0) end++;
    return new TextDecoder().decode(mem.subarray(p, end));
  }

  #withStr(s, fn) {
    const bytes = new TextEncoder().encode(String(s ?? ''));
    const p = this.m.wasm_alloc(bytes.length + 1);
    const mem = new Uint8Array(this.m.memory.buffer, p, bytes.length + 1);
    mem.set(bytes);
    mem[bytes.length] = 0;
    try {
      return fn(p);
    } finally {
      this.m.wasm_free(p);
    }
  }

  /**
   * Replace the engine's show with `manifest` and compile it. Order matters: families, channel types before the
   * fixture-type channels that name them, fixture types before fixtures, groups, cuelists with their cues, speed
   * masters before the effect rows bound to them.
   */
  build(manifest) {
    const m = this.m;
    if (!m) return false;
    this.manifest = manifest;
    this._views.clear();
    m.wasm_show_create();
    for (const f of manifest.families) this.#withStr(f.name, (n) => m.wasm_add_family(f.id, n, f.blend, f.reactGm));
    for (const c of manifest.channelTypes) this.#withStr(c.name, (n) => m.wasm_add_channel_type(c.id, c.family, n, c.blend, c.reactGm, c.defaultValue));
    for (const t of manifest.fixtureTypes) {
      this.#withStr(t.name, (n) => m.wasm_add_fixture_type(t.id, n));
      for (const ch of t.channels) m.wasm_ft_add_channel(t.id, ch.channelType, ch.subId, ch.dmxChannel, ch.res, ch.invert, 0, ch.defaultValue);
    }
    for (const f of manifest.fixtures) this.#withStr(f.name, (n) => m.wasm_add_fixture(f.id, n, f.fixtureType, f.universe, f.address));
    for (const g of manifest.groups) {
      this.#withStr(g.name, (n) => m.wasm_add_group(g.id, n));
      for (const l of g.lines) m.wasm_group_add_line(g.id, l.plus, l.target, l.from, l.thru, l.to);
    }
    for (const cl of manifest.cuelists) {
      this.#withStr(cl.name, (n) => m.wasm_add_cuelist(cl.id, n, cl.mode, cl.tracking, cl.fadeSec, cl.offFadeSec));
      for (const cue of cl.cues) {
        this.#withStr(cue.name, (n) => m.wasm_cl_add_cue(cl.id, cue.cueId, n, cue.fadeSec, cue.delaySec, cue.autoFollowSec));
        for (const v of cue.values) m.wasm_cue_set(cl.id, cue.cueId, v.fixtureId, v.subId, v.channelType, v.value);
      }
    }
    for (const s of manifest.speedMasters) this.#withStr(s.name, (n) => m.wasm_add_speedmaster(s.id, n, s.bpm));
    for (const e of manifest.effects) {
      this.#withStr(e.name, (n) => m.wasm_add_effect(e.id, n, e.speedHz, e.size));
      for (const r of e.rows) {
        m.wasm_effect_add_row(e.id, r.group, r.channelType, r.curve, r.curveOrigin, r.rateHz, r.size, r.mode, r.direction, r.buddying, r.wings, r.offset, r.swing, r.seed, r.width, r.master);
      }
    }
    this.built = m.wasm_show_compile() === 1;
    return this.built;
  }

  // ── live controls (no recompile) ──
  #live(fn) {
    if (this.m && this.built) fn(this.m);
  }
  grandMaster(v) {
    this.#live((m) => m.wasm_grand_master(v));
  }
  groupMaster(id, v) {
    this.#live((m) => m.wasm_group_master(id, v));
  }
  cuelistLevel(id, v) {
    this.#live((m) => m.wasm_cuelist_level(id, v));
  }
  cuelistGoto(id, cue) {
    this.#live((m) => (cue > 0 ? m.wasm_cuelist_goto(id, cue) : m.wasm_cuelist_off(id)));
  }
  cuelistSnap(id, cue) {
    this.#live((m) => (cue > 0 ? m.wasm_cuelist_snap(id, cue) : m.wasm_cuelist_off(id)));
  }
  cuelistOff(id) {
    this.#live((m) => m.wasm_cuelist_off(id));
  }
  effectSize(id, v) {
    this.#live((m) => m.wasm_effect_size(id, v));
  }
  speedMasterBpm(id, bpm) {
    this.#live((m) => m.wasm_speedmaster_bpm(id, bpm));
  }
  programmerSet(f, s, ct, v) {
    this.#live((m) => m.wasm_programmer_set(f, s, ct, v, 0));
  }
  programmerRelease(f, s, ct) {
    this.#live((m) => m.wasm_programmer_release(f, s, ct));
  }
  programmerClear() {
    this.#live((m) => m.wasm_programmer_clear());
  }

  /** Advance the engine by `deltaUs` (clamped to one minute). */
  tick(deltaUs) {
    if (!this.m || !this.built || !(deltaUs > 0)) return;
    this.m.wasm_show_tick(Math.min(Math.round(deltaUs), MAX_TICK_US));
  }

  timeUs() {
    return this.m ? this.m.wasm_show_time_us() : 0;
  }

  /**
   * The 512-byte frame of a universe. Every call re-renders the engine's output into one shared internal buffer
   * (so consume the view before reading another universe); only the view object is cached.
   */
  wire(universe = 1) {
    if (!this.m || !this.built) return null;
    const p = this.m.wasm_show_wire(universe);
    if (!p) return null;
    const buffer = this.m.memory.buffer;
    let e = this._views.get(universe);
    if (e && e.p === p && e.buffer === buffer) return e.view;
    e = { p, buffer, view: new Uint8Array(buffer, p, 512) };
    this._views.set(universe, e);
    return e.view;
  }

  /** A group's fixture ids as the compiler resolves them (the engine's own selection semantics). */
  groupFixtureIds(group) {
    if (!this.m || !this.built) return null;
    const cap = 2048;
    const ptr = this.m.wasm_alloc(cap * 4);
    if (!ptr) return null;
    try {
      const n = this.m.wasm_group_fixture_ids(group, ptr, cap);
      return Array.from(new Uint32Array(this.m.memory.buffer, ptr, n));
    } finally {
      this.m.wasm_free(ptr);
    }
  }
}
