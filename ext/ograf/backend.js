/**
 * OGraf server: EBU OGraf graphics (https://ograf.ebu.io) on layered renderers, controlled by parameter writes
 * (KV), by any OGraf Controller over the standard Server API, and by the panels.
 *
 * Graphics   every *.ograf.json under files/ograf/graphics and files/ograf/paper-shaders (ordinary stored files,
 *            served under /files/ograf/; the ones that ship with Studio Hub are seeded there, and uploads and manual
 *            copies land beside them).
 * Renderers  instances: KV channel.ograf.<r> = { name, description?, width, height, frameRate, renderType, order? }
 *            — any client adds, edits or removes a channel by writing that key (the Sources panel's Channels menu
 *            does); the manifest's config.renderers seeds `main` once. A renderer is drawn by renderer.html?renderer=<r> (OBS/vMix browser source). Its
 *            RenderTargets are sources: each has a stable `key` (the slugified name) and a numeric `layer` draw
 *            order (higher on top), one GraphicInstance per source. The OGraf Server API keeps using
 *            renderTarget = { "layer": <integer> } as the specification requires.
 *
 * Parameters (KV, one key per thing an operator changes; layout and encoding in ./state.js)
 *   ograf.<r>.<s>.graphic         graphic id: loads it on source <s> (a new key creates the source; deleting clears it)
 *   ograf.<r>.<s>.layer           draw order 0…999        ograf.<r>.<s>.playing   true plays (a take), false stops
 *   ograf.<r>.<s>.visible         show / hide             ograf.<r>.<s>.label     display name
 *   ograf.<r>.<s>.transform       { x, y, w, h, rotation, opacity, crop } (null fits the frame)
 *   ograf.<r>.<s>.data.<field>    one graphic field (updateAction; writes in one burst become one update)
 *   ograf.<r>.<s>.link.<field>    "<kv key>[#<path>]": the field follows that key's value ("lyrics.live#text",
 *                                 "media.program.live#file", "dmx.main.master"); `$visible` shows/hides the source
 * Outputs (read-only)
 *   ograf.<r>.<s>.state           { graphicId, instanceId, name, step, action, loadedAt, activeAt }
 *   ograf.presets.<id>            user presets: { name, graphic, data, thumbnail?, updated }; factory presets are
 *                                 read-only `v_presets` entries in a graphic's manifest
 * Actions   action.ograf.stopAll | clearAll ("renderer id"?), playSelected | nextStep ({ renderer, key })
 * Events    event.ograf.graphics (the graphics list changed) · event.ograf.presets · event.ograf.error
 * Requests ograf.<op> (NATS endpoints for the panels and the Rundown): graphics, graphic, presets, presetSave,
 *           presetDelete, presetApply, renderers, load, update, play, stop, custom, goToTime, schedule, clear,
 *           transform, move, rename, visible, link, rescan — owner-executed operations that write the same keys.
 *
 * Modules (./server/, one OGraf server object `og` that each module extends, created in this order)
 *   library.js      the graphics library (scan, watch, manifest helpers)
 *   composition.js  renderers, sources, their KV keys, exclusive slots, renderer pages and the operations
 *   links.js        source-owned links (watch the linked keys, apply values and visibility)
 *   presets.js      factory and user presets
 *   parameters.js   parameter writes from any client → operations; the startup replay
 *   api.js          the ograf.<op> requests and the Server API routes
 *
 * Server API (EBU OGraf Server API v1, mounted by the hub at /ograf/v1)
 *   GET  /                          GET /graphics            GET|DELETE /graphics/{id}
 *   GET  /graphics/{id}/thumbnail?file=…                     GET /renderers   GET /renderers/{id}
 *   GET  /renderers/{id}/target?renderTarget={"layer":1}     POST /renderers/{id}/customActions/{action}
 *   PUT  /renderers/{id}/target/graphicInstance/clear        POST …/graphicInstance/load
 *   POST …/graphicInstance/updateAction | playAction | stopAction | customActions/{action}
 *
 *   Sources with the same layer number form an exclusive slot: playing or showing one hides and stops
 *   the others; stopping/hiding it leaves the slot empty (no automatic fallback). The backend keeps
 *   this invariant (it writes the losers' playing/visible keys); renderer pages only display the state.
 *   Numeric RenderTargets select the active source in a slot; keyed selectors address one variant.
 *   request ograf.renderer.<r>.exec { instanceId, method, params }   answered by renderer pages
 *
 * Source links (`ograf.<r>.<s>.link.<field>`) name any KV key, not a bus address. They follow a renamed
 * source and survive a clear/reload under the same key; the backend watches each linked key once and applies
 * its values and visibility (a record's derived `visible` clears linked text; a media channel's live record
 * drives playback).
 *
 * Every `ograf.` key is persisted by the hub, so compositions survive restarts: the startup replay of the
 * parameters is the composition.
 */
import { badRequest } from '../../public/ext-http.js';
import { assembleRenderer } from './state.js';
import { createLibrary } from './server/library.js';
import { createComposition } from './server/composition.js';
import { createLinks } from './server/links.js';
import { createPresets } from './server/presets.js';
import { createParameters } from './server/parameters.js';
import { createApi } from './server/api.js';

export async function activate(ctx) {
  const { kv, config, log, warn } = ctx;
  // One server object: each module adds its functions to `og` and takes what it needs from the earlier ones.
  const og = {};
  for (const create of [createLibrary, createComposition, createLinks, createPresets, createParameters, createApi]) Object.assign(og, create(ctx, og));
  const { renderers, getRenderer, findSource, play, stop, clear, load, normalizeDefs, instanceConfig, rendererDef, addRenderer, applyInstance, validSources, validLinks, restored } = og;
  const unsubs = [...og.serve(), og.presetWatch];
  await og.presetWatch.ready;

  // ───────────────────────── actions ─────────────────────────
  // Named state changes an operator triggers; each runs the operations, which write the parameters.
  const renderersFor = (value) => (typeof value === 'string' && renderers.has(value) ? [renderers.get(value)] : [...renderers.values()]);
  const report = (what) => (err) => {
    warn(`${what}: ${err.message}`);
    ctx.events.error('error', err);
  };
  /** The source a selection-taking action addresses ({ renderer, key | layer | graphicInstanceId }). */
  const selected = (arg) => {
    if (!arg?.renderer) throw badRequest('select a source first');
    const r = getRenderer(arg.renderer);
    return { r, l: findSource(r, { key: arg.key, layer: arg.layer, graphicInstanceId: arg.graphicInstanceId }) };
  };
  const actionRuns = {
    stopAll: (arg) => {
      let n = 0;
      for (const r of renderersFor(typeof arg === 'string' ? arg : arg?.renderer)) {
        for (const l of r.layers.filter((x) => x.playing)) {
          n++;
          stop(r.id, { key: l.key }).catch(report('stopAll'));
        }
      }
      return { stopped: n };
    },
    clearAll: async (arg) => {
      let n = 0;
      for (const r of renderersFor(typeof arg === 'string' ? arg : arg?.renderer)) n += (await clear(r.id, [])).graphicInstances.length;
      return { cleared: n };
    },
    playSelected: (arg) => {
      const { r, l } = selected(arg);
      (l.playing ? stop(r.id, { key: l.key }) : play(r.id, { key: l.key })).catch(report('playSelected'));
      return { key: l.key, playing: !l.playing };
    },
    nextStep: (arg) => {
      const { r, l } = selected(arg);
      play(r.id, { key: l.key }, { delta: 1 }).catch(report('nextStep'));
      return { key: l.key };
    },
  };
  await ctx.actions.registerAll(actionRuns); // inputs and outputs: the manifest's "actions"

  // ───────────────────────── start ─────────────────────────

  await og.startLibrary();
  unsubs.push(og.stopLibrary);

  // Renderers are channel.ograf.<id> records; the manifest seeds the first.
  await ctx.channels.ready();
  let instanceList = ctx.channels.list(); // [[id, config]]
  if (!instanceList.length) {
    const seeded = normalizeDefs(Array.isArray(config.renderers) && config.renderers.length ? config.renderers : [{ id: 'main', name: 'Program' }]);
    instanceList = seeded.map((d, i) => [d.id, instanceConfig(d, i)]);
    for (const [id, cfg] of instanceList) await ctx.channels.put(id, cfg).catch((err) => warn(`channel.ograf.${id}: ${err.message}`));
  }
  // The parameter replay is the composition: restore it, then apply every write.
  await ctx.params.start();
  // Source keys of a renderer that no longer exists (its channel was deleted while this backend was down) are
  // stale: delete them. Presets are the only other persisted namespace under ograf.
  const rendererIds = new Set(instanceList.map(([id]) => id));
  let staleKeys = 0;
  for (const key of [...restored.keys()]) {
    const t = key.split('.');
    if (t.length < 4 || t[1] === 'presets' || rendererIds.has(t[1])) continue;
    restored.delete(key);
    staleKeys++;
    await kv.delete(key).catch((err) => warn(`${key}: ${err.message}`));
  }
  if (staleKeys) log(`removed ${staleKeys} key${staleKeys === 1 ? '' : 's'} of renderers that no longer exist`);
  const pendingLoads = [];
  for (const [id, cfg] of instanceList) {
    const def = rendererDef(id, cfg);
    if (!def) continue;
    const st = assembleRenderer(id, restored, def);
    for (const p of st.pending) pendingLoads.push({ rid: id, ...p });
    await addRenderer(def, cfg, { layers: validSources(st.layers), links: validLinks(st.links) });
  }
  restored.clear();
  og.markBooted();
  // A graphic written while the backend was down (no loaded state yet) is taken now.
  for (const p of pendingLoads) load(p.rid, { key: p.key }, p.graphic, { data: p.data }).catch(report(`load ${p.rid}/${p.key}`));

  // Links feed source fields from any KV key: watch the linked keys (their current values apply at once).
  og.startLinks();
  unsubs.push(og.stopLinks);

  // Channels follow their instance records live (the Sources panel's Channels menu, or any client).
  let instanceChain = Promise.resolve();
  unsubs.push(
    ctx.channels.watch((id, cfg, meta) => {
      if (meta?.initial) return;
      instanceChain = instanceChain.then(() => applyInstance(id, cfg)).catch(report(`channel.ograf.${id}`));
    }),
  );
  await ctx.cues.register({
    id: 'graphic',
    title: 'Graphic',
    i18n: { sk: { title: 'Grafika' } },
    icon: 'grid',
    // Load a graphic on a source and play it: two parameter writes (fields can be added between them).
    effects: [
      { address: `ograf.${instanceList[0]?.[0] ?? 'main'}.cue.graphic`, value: '' },
      { address: `ograf.${instanceList[0]?.[0] ?? 'main'}.cue.playing`, value: true },
    ],
    match: 'ograf.>',
    order: 30,
  });

  unsubs.push(ctx.bus.subscribe('ograf.renderer.*.hello', (_d, subject) => og.lastSeen.set(subject.split('.')[2], Date.now())));

  log(`OGraf Server API at /ograf/v1 · renderers: ${[...renderers.keys()].join(', ')}`);
  return async () => {
    for (const off of unsubs) off?.();
    for (const rid of [...og.outputRecords.keys()]) await og.dropRendererOutput(rid);
  };
}
