/**
 * DMX show files: the file side of DMX Lighting, kept out of its engine (dmx-host runs on small machines too).
 *
 *   dmx-files/@command/save { name }   the show → files/dmx/shows/<name>.show.json, on this agent
 *   dmx-files/@command/load { name }   replace the show with a saved one ("demo": DMX Lighting's demo.show.json)
 *   dmx-files/@shows                   { shows: [{ name, file, size, modified, agent?, bundled? }] }
 *   dmx-files/@import { file }         a GDTF file in files/dmx/gdtf/ → fixture-type records, artwork in
 *                                      files/dmx/media/; replies { fixtureTypes: [id], warnings }
 *
 * The files stay in DMX Lighting's namespace (files/dmx/), as before. This backend owns no keys: it writes the show
 * through the engine's set requests (ctx.kv), so the engine checks every record as it does any client's, and it
 * reads which keys a show holds from DMX Lighting's manifest in the catalog (server/shows.js). Files are read
 * through the agent's gateway, which answers from any agent that has them.
 */
import { createFiles } from '../../public/files.js';
import { importGdtf } from './server/gdtf.js';
import { plan, recordsOf, showPath, snapshot, validName } from './server/shows.js';

const fail = (code, message) => Object.assign(new Error(message), { code });

export async function activate(ctx) {
  const hub = process.env.STUDIO_HTTP_URL ?? '';
  const files = createFiles('dmx', { bus: ctx.bus, base: hub });

  async function manifest() {
    const rec = await ctx.kv.get('catalog/dmx').catch(() => null);
    if (!rec?.manifest?.properties) throw fail('unavailable', 'DMX Lighting is not in the catalog');
    return rec.manifest;
  }

  /** The bytes at a gateway path, or null when no agent has them. */
  async function fetchBytes(urlPath) {
    const res = await fetch(`${hub}${urlPath}`, { cache: 'no-store' });
    if (res.status === 404) return null;
    if (!res.ok) throw fail('unavailable', `${urlPath}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async function readShow(name) {
    const url = name === 'demo' ? '/n/dmx/demo.show.json' : files.url(showPath(name)).slice(hub.length);
    const bytes = await fetchBytes(url);
    if (!bytes) throw fail('not-found', name === 'demo' ? 'the demo show is not available' : `no agent has ${showPath(name)}`);
    let doc;
    try {
      doc = JSON.parse(bytes.toString('utf8'));
    } catch (err) {
      throw fail('invalid', `${showPath(name)}: ${err.message}`);
    }
    return recordsOf(doc);
  }

  async function save({ name }) {
    if (!validName(name)) throw fail('invalid', `invalid show name ${JSON.stringify(name)}`);
    const doc = snapshot(await ctx.kv.getAll('dmx/**'), await manifest());
    await files.put(showPath(name), JSON.stringify(doc, null, 2) + '\n', { type: 'application/json' });
    ctx.log(`saved ${showPath(name)} (${Object.keys(doc.records).length} records)`);
  }

  async function load({ name }) {
    if (!validName(name)) throw fail('invalid', `invalid show name ${JSON.stringify(name)}`);
    const records = await readShow(name);
    const { deletes, puts, skipped } = plan(await ctx.kv.getAll('dmx/**'), records, await manifest());
    for (const key of deletes) {
      // A delete cascades in the engine: a dependent may be gone already.
      await ctx.kv.delete(key).catch((err) => {
        if (err.code !== 'not-found') throw err;
      });
    }
    const failed = [];
    for (const [key, value] of puts) {
      await ctx.kv.put(key, value).catch((err) => failed.push(`${key}: ${err.message}`));
    }
    if (skipped.length) ctx.warn(`load ${name}: skipped ${skipped.length} key(s) a show does not hold (${skipped.slice(0, 3).join(', ')})`);
    if (failed.length) throw fail('invalid', `${failed.length} record(s) refused: ${failed.slice(0, 3).join('; ')}`);
    ctx.log(`loaded ${name}: ${puts.length} written, ${deletes.length} deleted`);
  }

  async function shows() {
    const entries = await files.list('shows').catch((err) => (err.status === 404 || /404/.test(err.message) ? [] : Promise.reject(err)));
    const newest = new Map();
    for (const e of entries) {
      if (e.type !== 'file' || !e.name.endsWith('.show.json')) continue;
      const name = e.name.slice(0, -'.show.json'.length);
      if (!validName(name) || (newest.get(name)?.modified ?? -1) >= e.mtime) continue;
      newest.set(name, { name, file: showPath(name), size: e.size, modified: e.mtime, ...(e.agent ? { agent: e.agent } : {}) });
    }
    const list = [...newest.values()].sort((a, b) => a.name.localeCompare(b.name));
    list.push({ name: 'demo', file: null, size: null, modified: null, bundled: true });
    return { shows: list };
  }

  async function importFile(arg) {
    let file = String(arg?.file ?? '');
    for (const prefix of ['/files/dmx/', 'gdtf/']) if (file.startsWith(prefix)) file = file.slice(prefix.length);
    if (!file || file.includes('/') || file.includes('\\') || file.split('.').every((s) => s === '') || file.includes('..')) {
      throw fail('invalid', `invalid GDTF file ${JSON.stringify(arg?.file)}`);
    }
    const bytes = await fetchBytes(files.url(`gdtf/${file}`).slice(hub.length));
    if (!bytes) throw fail('not-found', `no agent has gdtf/${file}`);
    const byId = (all, kind) => new Map([...all].filter(([k]) => k.startsWith(`dmx/${kind}/`) && k.split('/').length === 3).map(([k, v]) => [Number(k.split('/')[2]), v]));
    const stored = await ctx.kv.getAll('dmx/**');
    const out = importGdtf(bytes, {
      families: byId(stored, 'family'),
      channelTypes: byId(stored, 'channel-type'),
      fixtureTypes: byId(stored, 'fixture-type'),
    });
    // Artwork that could not be stored leaves no URL behind in the records.
    const lost = new Set();
    for (const m of out.media) {
      await files.put(`media/${m.name}`, m.bytes).catch((err) => {
        lost.add(`/files/dmx/media/${m.name}`);
        out.warnings.push(`media ${m.name}: ${err.message}`);
      });
    }
    if (lost.size) {
      for (const ft of out.fixtureTypes.values()) {
        if (lost.has(ft.image)) ft.image = '';
        for (const g of ft.gobos ?? []) if (lost.has(g.image)) g.image = '';
      }
    }
    for (const [kind, map] of [['family', out.families], ['channel-type', out.channelTypes], ['fixture-type', out.fixtureTypes]]) {
      for (const [id, value] of map) await ctx.kv.put(`dmx/${kind}/${id}`, value);
    }
    for (const w of out.warnings) ctx.warn(`import ${file}: ${w}`);
    ctx.log(`imported ${file}: ${out.fixtureTypes.size} fixture type(s)`);
    return { fixtureTypes: [...out.fixtureTypes.keys()], warnings: out.warnings };
  }

  await ctx.commands.registerAll({ save, load });
  const stops = [ctx.bus.serve('dmx-files/@shows', () => shows()), ctx.bus.serve('dmx-files/@import', (arg) => importFile(arg))];
  for (const s of stops) if (s?.ready) await s.ready;
  return () => stops.forEach((s) => s?.());
}
