/**
 * Parameter writes from any client (`ograf/<r>/<s>/…`): a write is a take. Data fields written in one burst
 * become one updateAction; the startup replay is collected in `restored` and becomes the composition.
 */
import { notFound, badRequest } from '../../../sdk/node/ext-http.js';
import { decodeToken, sourcePrefix } from '../state.js';
import { parseLink } from '../../../public/link.js';

export function createParameters(ctx, og) {
  const { warn } = ctx;
  const { bump, clear, getGraphic, getRenderer, inflight, jsonOf, linkChanged, load, move, play, publish, renderers, setSourceLink, setTransform, setVisible, stop, update, written } = og;

  // ───────────────────────── parameters (KV writes from any client) ─────────────────────────
  // A write is a take: graphic loads, playing true plays from the first step, data fields update the graphic.
  // Our own writes (publish) come back as `own` and are not applied again; the startup replay is the
  // composition and only restores it.
  let bootedResolve;
  const booted = new Promise((resolve) => (bootedResolve = resolve));
  const restored = new Map(); // key → value from the startup replay

  const pendingData = new Map(); // "r\0key" → { rid, key, data }: field writes of one burst become one updateAction
  let dataTimer = null;
  const flushData = () => {
    clearTimeout(dataTimer);
    dataTimer = null;
    const batch = [...pendingData.values()];
    pendingData.clear();
    for (const { rid, key, data } of batch) {
      update(rid, { key }, { data }).catch((err) => {
        warn(`${sourcePrefix(rid, key)}data: ${err.message}`);
        ctx.events.error('error', err, { address: `${sourcePrefix(rid, key)}data` });
        const r = renderers.get(rid);
        if (r) publish(r);
      });
    }
  };
  const queueData = (rid, key, field, value) => {
    const id = `${rid}\0${key}`;
    const entry = pendingData.get(id) ?? { rid, key, data: {} };
    entry.data[field] = value;
    pendingData.set(id, entry);
    dataTimer ??= setTimeout(flushData, 0);
  };
  const takePendingData = (rid, key) => {
    const id = `${rid}\0${key}`;
    const entry = pendingData.get(id);
    pendingData.delete(id);
    return entry?.data;
  };

  function applyParam(key, value) {
    const [, rid, s, kind, ...rest] = key.split('/');
    const fail = (err) => {
      warn(`${key}: ${err.message}`);
      ctx.events.error('error', err, { address: key });
      const r = renderers.get(rid);
      if (r) publish(r); // put the truth back
    };
    const attempt = (fn) => {
      try {
        Promise.resolve(fn()).catch(fail);
      } catch (err) {
        fail(err);
      }
    };
    const r = renderers.get(rid);
    if (!r) return fail(notFound(`Renderer "${rid}"`));
    const l = r.layers.find((x) => x.key === s);
    if (kind === 'data') {
      if (rest.length !== 1 || value === undefined) return;
      if (!l) return fail(notFound(`Source "${s}"`));
      return queueData(rid, s, decodeToken(rest[0]), value);
    }
    if (kind === 'graphic') {
      const data = takePendingData(rid, s);
      flushData();
      if (value === undefined) return l ? attempt(() => clear(rid, [{ key: s }])) : undefined;
      return attempt(() => load(rid, { key: s }, String(value), { data }));
    }
    flushData(); // field writes of the same burst reach the graphic before it plays or moves
    if (kind === 'link') {
      if (rest.length !== 1) return;
      const field = decodeToken(rest[0]);
      if (!l) {
        // A link on a cleared key is kept: it reattaches when a graphic is loaded under that key again.
        if (value !== undefined && !parseLink(value)) return fail(badRequest(`"${value}" is not a link`));
        r.links ??= {};
        if (value === undefined) {
          delete r.links[s]?.[field];
          if (r.links[s] && !Object.keys(r.links[s]).length) delete r.links[s];
        } else (r.links[s] ??= {})[field] = value;
        linkChanged(rid);
        return;
      }
      return attempt(() => setSourceLink(rid, { key: s }, field, value ?? null));
    }
    if (!l) return fail(notFound(`Source "${s}"`));
    switch (kind) {
      case 'playing':
        return attempt(() => (value === true ? play(rid, { key: s }, { goto: 0 }) : stop(rid, { key: s })));
      case 'visible':
        return attempt(() => setVisible(rid, { key: s }, value !== false));
      case 'layer':
        return attempt(() => move(rid, { key: s }, value));
      case 'label':
        l.label = typeof value === 'string' && value.trim() ? value.trim().slice(0, 80) : undefined;
        return publish(r);
      case 'transform':
        return attempt(() => setTransform(rid, { key: s }, value ?? null));
      default:
        return fail(badRequest(`unknown OGraf parameter "${kind}"`));
    }
  }

  // What cannot work whatever is on air: a renderer that is not there, a graphic the library does not have. (A source
  // that is not loaded is no such case: a cue may load it first.)
  const check = async (value, { key, own, deleted }) => {
    if (own || deleted) return;
    await booted;
    const [, rid, , kind] = key.split('/');
    getRenderer(rid);
    if (kind === 'graphic') getGraphic(String(value));
  };

  const onParam = async (value, meta) => {
    const { key } = meta;
    if (meta.initial) {
      if (value !== undefined) {
        restored.set(key, value);
        written.set(key, jsonOf(value));
      }
      return;
    }
    if (meta.own) return bump(key, -1);
    const json = value === undefined ? undefined : jsonOf(value);
    if (inflight.has(key)) {
      /* ours lands after it: written already holds our value */
    } else if (json === undefined) written.delete(key);
    else written.set(key, json);
    await booted;
    applyParam(key, value);
  };
  ctx.params.on('ograf/*/*/*/**', onParam, { check });

  const markBooted = () => bootedResolve();

  return {
    restored,
    markBooted,
  };
}
