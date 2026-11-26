/**
 * The interfaces: NATS requests `ograf.<op>` for the panels and the Rundown, and the EBU OGraf Server API
 * (HTTP, mounted by the hub at /ograf/v1 and forwarded to ext.ograf.http).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { handle, ApiError, notFound, badRequest } from './ext-http.js';
import { slugify } from '../keys.js';

const SERVER_INFO = {
  name: 'Studio Hub OGraf Server',
  description: 'OGraf graphics on layered renderers (OBS/vMix browser sources), part of Studio Hub',
  author: { name: 'Studio Hub' },
  version: '1.0.0',
};
const RENDER_TARGET_SCHEMA = {
  type: 'object',
  properties: { layer: { type: 'integer', title: 'Layer', description: 'Layer number; higher layers are drawn on top', minimum: 0, maximum: 999 } },
  required: ['layer'],
};
const RENDERER_ACTIONS = [
  { id: 'stopAll', name: 'Stop all', description: 'Call stopAction() on every source' },
  { id: 'clearAll', name: 'Clear all', description: 'Remove every GraphicInstance' },
];

export function createApi(ctx, og) {
  const { bus, kv, files, warn } = ctx;
  const { absUrl, activeSourceAt, applyPreset, clear, clientInfo, custom, deletePreset, getGraphic, getRenderer, goToTime, graphics, hidden, layerNo, listInfo, load, move, play, presetsList, rename, rendererPages, renderers, savePreset, scan, schedule, setSourceLink, setTransform, setVisible, stop, update, visibleGraphics } = og;

  // ───────────────────────── requests (panels, Rundown): ograf.<op> ─────────────────────────

  const ops = {
    /**
     * The editor schema for one source address, for the Rundown Cue panel (`x-ui.remote`). A data field
     * comes from the cue's graphic action (or the loaded source); a graphic address lists the library.
     * `dependsOn` tells the editor which action value makes the schema stale.
     */
    schema: (d) => {
      const address = typeof d?.address === 'string' ? d.address.trim() : '';
      const actions = Array.isArray(d?.actions) ? d.actions : [];
      const data = /^(ograf\.[^.]+\.[^.]+)\.data\.([\w-]+)$/.exec(address);
      if (data) {
        const [, base, field] = data;
        const [, rid, key] = base.split('.');
        const source = renderers.get(rid)?.layers?.find((l) => l.key === key);
        const chosen = actions.find((a) => a?.address === `${base}.graphic`)?.value;
        const graphicId = typeof chosen === 'string' && chosen ? chosen : source?.graphicId;
        const g = graphicId ? graphics.get(graphicId) : null;
        const prop = g?.manifest?.schema?.properties?.[field];
        if (!prop) throw notFound(`No field "${field}" on graphic "${graphicId ?? address}"`);
        const root = { ...prop, $defs: { ...(g.manifest.$defs ?? {}), ...(g.manifest.schema?.$defs ?? {}) } };
        return { extId: 'ograf', schema: prop, root, dependsOn: [`${base}.graphic`] };
      }
      if (/^ograf\.[^.]+\.[^.]+\.graphic$/.test(address)) {
        const list = visibleGraphics();
        const base = address.slice(0, -'.graphic'.length);
        const chosen = actions.find((a) => a?.address === address)?.value;
        const g = typeof chosen === 'string' && chosen ? graphics.get(chosen) : null;
        const defaults = Object.entries(g?.manifest?.schema?.properties ?? {})
          .filter(([, p]) => p && Object.hasOwn(p, 'default'))
          .map(([field, p]) => ({ address: `${base}.data.${field}`, value: structuredClone(p.default) }));
        return {
          extId: 'ograf',
          schema: {
            type: 'string',
            titleKey: 'schemas.source.graphic',
            descriptionKey: 'schemas.source.graphic.description',
            gddType: 'select',
            enum: list.map((x) => x.manifest.id),
            gddOptions: { labels: Object.fromEntries(list.map((x) => [x.manifest.id, x.manifest.name ?? x.manifest.id])) },
          },
          dependsOn: [address],
          actionsPrefix: `${base}.data.`,
          actions: defaults,
        };
      }
      return null;
    },
    graphics: () => visibleGraphics().map((g) => clientInfo(g)),
    graphic: (d) => clientInfo(getGraphic(d.graphicId), { full: true }),
    presets: () => presetsList(),
    presetSave: (d) => savePreset(d),
    presetDelete: (d) => deletePreset(d),
    presetApply: (d) => applyPreset(d),
    renderers: () => [...renderers.values()].map(({ layers, links, instance, ...r }) => ({ ...r, layers: layers.length })),
    load: (d) => load(d.renderer, d, d.graphicId, { data: d.data, label: d.label }),
    update: (d) => update(d.renderer, d, { data: d.data, skipAnimation: d.skipAnimation }),
    play: (d) => play(d.renderer, d, d),
    stop: (d) => stop(d.renderer, d, d),
    custom: (d) => custom(d.renderer, d, d.actionId, d),
    goToTime: (d) => goToTime(d.renderer, d, d.timestamp),
    schedule: (d) => schedule(d.renderer, d, d.schedule),
    clear: (d) => clear(d.renderer, d.filters ?? (d.graphicInstanceId ? [{ graphicInstanceId: d.graphicInstanceId }] : d.key ? [{ key: d.key }] : d.layer != null ? [{ layer: d.layer }] : [])),
    transform: (d) => setTransform(d.renderer, d, d.transform),
    move: (d) => move(d.renderer, d, d.to, { swap: d.swap === true }),
    rename: (d) => rename(d.renderer, d, d.label),
    visible: (d) => setVisible(d.renderer, d, d.visible),
    link: (d) => setSourceLink(d.renderer, d, d.field, d.link ?? null),
    rescan: async () => (await scan(), { graphics: graphics.size }),
  };
  // ───────────────────────── OGraf Server API (HTTP) ─────────────────────────

  const routes = [
    ['GET', /^\/$/, () => SERVER_INFO],
    ['GET', /^\/graphics$/, () => ({ graphics: visibleGraphics().map(listInfo) })],
    [
      'GET',
      /^\/graphics\/([^/]+)$/,
      ([id]) => {
        const g = getGraphic(id);
        return { graphic: g.manifest, metadata: { createdAt: g.birthtime.toISOString(), updatedAt: g.mtime.toISOString() } };
      },
    ],
    [
      'DELETE',
      /^\/graphics\/([^/]+)$/,
      async ([id], req) => {
        const g = getGraphic(id);
        hidden.add(g.manifest.id); // hidden right away; on-air instances keep working
        await kv.put('config.ograf.hidden', [...hidden]);
        if (req.query.force === 'true' || req.query.force === '1') {
          // Delete through the hub's /files API (like every write): the rules live in one place and
          // watchers get files.ograf.changed. Already gone is fine (force).
          await files.remove(g.file).catch((err) => {
            if (err?.status !== 404) throw err;
          });
          hidden.delete(g.manifest.id);
          await kv.put('config.ograf.hidden', [...hidden]);
          await scan();
        }
        return {};
      },
    ],
    [
      'GET',
      /^\/graphics\/([^/]+)\/thumbnail$/,
      async ([id], req) => {
        const g = getGraphic(id);
        const file = req.query.file;
        if (!file) throw badRequest('the "file" query parameter is required');
        if (!(g.manifest.thumbnails ?? []).some((t) => t.file === file)) throw notFound(`Thumbnail "${file}"`);
        // A local file is served as the image itself (the Server API says 200 + image bytes).
        // Absolute URLs stay redirects: they are outside the graphic package.
        if (/^(https?:)?\/\//.test(file) || file.startsWith('/')) return { redirect: absUrl(g, file) };
        const base = path.resolve(path.dirname(g.abs));
        const abs = path.resolve(base, file);
        if (!abs.startsWith(base + path.sep)) throw notFound(`Thumbnail "${file}"`);
        let buf;
        try {
          buf = await fsp.readFile(abs);
        } catch {
          throw notFound(`Thumbnail "${file}"`);
        }
        const type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[path.extname(abs).toLowerCase()] ?? 'application/octet-stream';
        return { status: 200, headers: { 'content-type': type, 'cache-control': 'public, max-age=3600' }, bodyBase64: buf.toString('base64') };
      },
    ],
    ['GET', /^\/renderers$/, () => ({ renderers: [...renderers.values()].map((r) => ({ id: r.id, name: r.name, ...(r.description ? { description: r.description } : {}) })) })],
    [
      'GET',
      /^\/renderers\/([^/]+)$/,
      async ([rid]) => {
        const r = getRenderer(rid);
        const pages = await rendererPages(r);
        return {
          renderer: {
            id: r.id,
            name: r.name,
            ...(r.description ? { description: r.description } : {}),
            renderType: r.renderType ?? 'realtime',
            customActions: RENDERER_ACTIONS,
            renderCharacteristics: { resolution: { width: r.width, height: r.height }, frameRate: r.frameRate, accessToPublicInternet: true },
            renderTargetSchema: RENDER_TARGET_SCHEMA,
            status: pages ? { status: 'OK', message: `${pages} renderer page${pages === 1 ? '' : 's'} connected` } : { status: 'WARNING', message: `No renderer page open (open /ext/ograf/renderer.html?renderer=${r.id})` },
            renderTargets: r.layers.map((l) => targetInfo(l)),
          },
        };
      },
    ],
    [
      'GET',
      /^\/renderers\/([^/]+)\/target$/,
      ([rid], req) => {
        const r = getRenderer(rid);
        let t = req.query.renderTarget;
        if (typeof t === 'string') {
          try {
            t = JSON.parse(t);
          } catch {
            /* layerNo() reports the parse error below */
          }
        }
        const key = req.query.key ?? (t && typeof t === 'object' ? t.key : null);
        if (key) {
          const l = r.layers.find((x) => x.key === key) ?? r.layers.find((x) => x.key === slugify(key));
          return l ? targetInfo(l) : { key, name: key, graphicInstances: [] };
        }
        const n = layerNo(t);
        const l = activeSourceAt(r, n);
        return l ? targetInfo(l) : { renderTarget: { layer: n }, name: `Layer ${n}`, graphicInstances: [] };
      },
    ],
    [
      'POST',
      /^\/renderers\/([^/]+)\/customActions\/([^/]+)$/,
      async ([rid, action], req) => {
        const r = getRenderer(rid);
        if (action === 'clearAll') return { result: await clear(rid, []) };
        if (action === 'stopAll') return { result: await Promise.all(r.layers.filter((l) => l.playing).map((l) => stop(rid, { key: l.key }, req.body ?? {}))) };
        throw notFound(`CustomAction "${action}"`);
      },
    ],
    ['PUT', /^\/renderers\/([^/]+)\/target\/graphicInstance\/clear$/, ([rid], req) => clear(rid, Array.isArray(req.body?.filters) ? req.body.filters : [])],
    [
      'POST',
      /^\/renderers\/([^/]+)\/target\/graphicInstance\/load$/,
      ([rid], req) => {
        const b = req.body ?? {};
        if (!b.graphicId) throw badRequest('"graphicId" is required');
        if (b.renderTarget == null && b.key == null && b.layer == null) throw badRequest('"renderTarget" or "key" is required');
        return load(rid, { renderTarget: b.renderTarget, key: b.key, layer: b.layer }, b.graphicId, b.params ?? {});
      },
    ],
    ['POST', /^\/renderers\/([^/]+)\/target\/graphicInstance\/updateAction$/, ([rid], req) => update(rid, instanceSel(req.body), req.body.params ?? {})],
    ['POST', /^\/renderers\/([^/]+)\/target\/graphicInstance\/playAction$/, ([rid], req) => play(rid, instanceSel(req.body), req.body.params ?? {})],
    ['POST', /^\/renderers\/([^/]+)\/target\/graphicInstance\/stopAction$/, ([rid], req) => stop(rid, instanceSel(req.body), req.body.params ?? {})],
    ['POST', /^\/renderers\/([^/]+)\/target\/graphicInstance\/customActions\/([^/]+)$/, ([rid, action], req) => custom(rid, instanceSel(req.body), action, req.body.params ?? {})],
  ];
  function instanceSel(body) {
    if (!body?.graphicInstanceId) throw badRequest('"graphicInstanceId" is required');
    if (body.renderTarget == null && body.key == null) throw badRequest('"renderTarget" or "key" is required');
    return { renderTarget: body.renderTarget, key: body.key, graphicInstanceId: body.graphicInstanceId };
  }
  function targetInfo(l) {
    const g = graphics.get(l.graphicId);
    return {
      key: l.key,
      renderTarget: { layer: l.layer },
      name: l.label ?? l.name ?? `Layer ${l.layer}`,
      graphicInstances: [{ graphicInstanceId: l.instanceId, graphic: g ? listInfo(g) : { id: l.graphicId, name: l.name } }],
    };
  }

  /** Answer the requests (`ograf.<op>`) and the Server API mount; returns the stop functions. */
  function serve() {
    return [
      ...Object.entries(ops).map(([op, fn]) => bus.serve(`ograf.${op}`, (d) => fn(d ?? {}))),
      bus.serve(
        `ext.${ctx.extension.id}.http`,
        handle(routes, (err, req) => {
          if (!(err instanceof ApiError)) warn(`Server API ${req.method} ${req.path}: ${err.message}`);
        }),
      ),
    ];
  }

  return {
    serve,
  };
}
