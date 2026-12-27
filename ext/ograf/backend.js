/**
 * OGraf server: EBU OGraf graphics on layered renderers, driven by KV parameters, the Server API and the panels.
 * Renderers are `channel/ograf/<r>` instances; their sources are `ograf/<r>/<s>/…` keys. The modules in
 * ./server/ extend one `og` object in creation order: library, composition, links, presets, parameters, api.
 * The Server API is mounted at `/ograf/v1`; owner requests are `ograf/<op>`.
 * Keys, links, modules and the API: ext/ograf/README.md.
 */
import { fail } from '@studio/codes';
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
  const unsubs = [];
  unsubs.push(og.presetWatch);
  await og.presetWatch.ready;

  // ───────────────────────── commands ─────────────────────────
  // Named state changes an operator triggers; each runs the operations, which write the parameters.
  /** The channels a command for all sources is for: the one it names (`{ channel }`, or its id alone), else every one. */
  const renderersFor = (arg) => {
    if (arg?.renderer) throw fail('invalid', 'the channel is named by "channel"'); // its name before: never taken for "all channels"
    const id = typeof arg === 'string' ? arg : arg?.channel;
    return renderers.has(id) ? [renderers.get(id)] : [...renderers.values()];
  };
  const report = (what) => (err) => {
    warn(`${what}: ${err.message}`);
    ctx.events.error('error', err);
  };
  /** The source a command is for ({ channel, key | layer | graphicInstanceId }); null when the panel has none selected: the command then does nothing. */
  const selected = (arg) => {
    if (!arg?.channel) return null;
    const r = getRenderer(arg.channel);
    return { r, l: findSource(r, { key: arg.key, layer: arg.layer, graphicInstanceId: arg.graphicInstanceId }) };
  };
  const commandRuns = {
    stopAll: (arg) => {
      let n = 0;
      for (const r of renderersFor(arg)) {
        for (const l of r.layers.filter((x) => x.playing)) {
          n++;
          stop(r.id, { key: l.key }).catch(report('stopAll'));
        }
      }
      return { stopped: n };
    },
    clearAll: async (arg) => {
      let n = 0;
      for (const r of renderersFor(arg)) n += (await clear(r.id, [])).graphicInstances.length;
      return { cleared: n };
    },
    playSelected: (arg) => {
      const at = selected(arg);
      if (!at) return {};
      const { r, l } = at;
      (l.playing ? stop(r.id, { key: l.key }) : play(r.id, { key: l.key })).catch(report('playSelected'));
      return { key: l.key, playing: !l.playing };
    },
    nextStep: (arg) => {
      const at = selected(arg);
      if (!at) return {};
      const { r, l } = at;
      play(r.id, { key: l.key }, { delta: 1 }).catch(report('nextStep'));
      return { key: l.key };
    },
    prevStep: (arg) => {
      const at = selected(arg);
      if (!at) return {};
      const { r, l } = at;
      play(r.id, { key: l.key }, { delta: -1 }).catch(report('prevStep'));
      return { key: l.key };
    },
  };
  await ctx.commands.registerAll(commandRuns); // inputs and outputs: the manifest's "commands"

  // ───────────────────────── start ─────────────────────────

  await og.startLibrary();
  unsubs.push(og.stopLibrary);

  // Renderers are channel/ograf/<id> records; the manifest seeds the first.
  const defs = normalizeDefs(Array.isArray(config.renderers) && config.renderers.length ? config.renderers : [{ id: 'main', name: 'Program' }]);
  ctx.params.seedChannels(Object.fromEntries(defs.map((d, i) => [d.id, instanceConfig(d, i)])));
  // The parameter replay is the composition: restore it, then apply every write.
  await ctx.params.start();
  const instanceList = ctx.params.entries('channel/ograf/').map(([key, cfg]) => [key.split('/')[2], cfg]);
  // Source keys of a renderer that no longer exists (its channel was deleted while this backend was down) are
  // stale: delete them. Presets are the only other persisted namespace under ograf/
  const rendererIds = new Set(instanceList.map(([id]) => id));
  let staleKeys = 0;
  for (const key of [...restored.keys()]) {
    const t = key.split('/');
    if (t.length < 4 || t[1] === 'presets' || rendererIds.has(t[1])) continue;
    restored.delete(key);
    staleKeys++;
    await ctx.params.delete(key).catch((err) => warn(`${key}: ${err.message}`));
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
  // The service starts only now: a request that arrives during activation must not see a half-built renderer
  // list (ograf/@graphics answered before the seeded channel existed, and clear/load then failed with 404).
  unsubs.push(...og.serve());
  og.markBooted();
  // A graphic written while the backend was down (no loaded state yet) is taken now.
  for (const p of pendingLoads) load(p.rid, { key: p.key }, p.graphic, { data: p.data }).catch(report(`load ${p.rid}/${p.key}`));

  // Links feed source fields from any KV key: watch the linked keys (their current values apply at once).
  og.startLinks();
  unsubs.push(og.stopLinks);

  // Channels follow their instance records live (the Sources panel's Channels menu, or any client), one
  // change at a time; one that applyInstance throws on is refused.
  unsubs.push(ctx.params.on('channel/ograf/*', (cfg, { key }) => applyInstance(key.split('/')[2], cfg)));

  unsubs.push(ctx.bus.subscribe('ograf/renderer/*/@hello', (_d, key) => og.lastSeen.set(key.split('/')[2], Date.now())));

  log(`OGraf Server API at /ograf/v1 · renderers: ${[...renderers.keys()].join(', ')}`);
  return async () => {
    for (const off of unsubs) off?.();
  };
}
