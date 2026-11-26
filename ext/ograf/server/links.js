/**
 * Source-owned links: a field of a source follows any KV key (`ograf.<r>.<s>.link.<field>` =
 * "<kv key>[#<path>]"). The backend watches each linked key once and applies its values and visibility.
 */
import { isMediaTransport, mediaItemKind, mediaVisible } from '../../../public/media-channel.js';
import { liveChannelOfLink, parseLink, resolveLink } from '../state.js';
import { sameValue } from './library.js';

export function createLinks(ctx, og) {
  const { kv, warn } = ctx;
  const { graphics, play, renderers, setVisible, stop, update } = og;

  // ── source-owned links ───────────────────────────────────────────────
  // A link lives on the source key (`r.links[key][field] = "<kv key>#<path>"`, ./state.js) and names any KV
  // key: a presenter's live record (`lyrics.live#text`), a media channel (`media.program.live#file`) or a plain
  // value (`dmx.main.master`). The backend watches every linked key once, applies the resolved values to the
  // linked fields and drives visibility; the key's owner knows nothing about its consumers. Nothing has to be
  // rewritten when a source is renamed or moved.

  async function showSource(r, l) {
    if (l.visible !== false && l.playing) return;
    if (l.playing) return setVisible(r.id, { key: l.key }, true);
    return play(r.id, { key: l.key }, { skipAnimation: true });
  }

  async function hideSource(r, l) {
    if (l.visible === false && !l.playing) return;
    return stop(r.id, { key: l.key }, { skipAnimation: true });
  }

  const linkValues = new Map(); // watched KV key → its current value (absent until known)
  const linkWatches = new Map(); // KV key → watch off
  let linksLive = false; // watches start once the composition is restored (startLinks)

  /** Whether a record says it is on air: a presenter's derived `visible` (records without one count as on). */
  const recordOn = (value) => !(value && typeof value === 'object' && !Array.isArray(value) && value.visible === false);

  /**
   * Apply every link of one source from the current values of the linked keys. Text from a record that is off
   * air is cleared, unless the source has a `$visible` link (then the graphic animates out with its last text).
   * A link to a timed transport's file keeps the field ready, follows the transport's visibility and pause, and
   * only shows the source when its graphic can play the item's kind. Any channel live record counts (the
   * extension id is not media-specific); a record of that shape from a plain key counts too.
   */
  async function applySourceLinks(r, l) {
    const links = r.links?.[l.key];
    if (!links) return;
    const visLink = parseLink(links.$visible);
    const patch = {};
    let show = null;
    let fileLive = null;
    let fileOk = true;

    for (const [field, link] of Object.entries(links)) {
      if (field === '$visible') continue;
      const p = parseLink(link);
      if (!p || !linkValues.has(p.key)) continue;
      const rec = linkValues.get(p.key);
      let next = resolveLink(rec, p.path);
      const transport = !!liveChannelOfLink(p) || isMediaTransport(rec);
      if (transport && p.path === 'file') {
        const itemKind = mediaItemKind(rec);
        const declaredKind = graphics.get(l.graphicId)?.manifest?.mediaKind;
        const sourceKind = typeof declaredKind === 'string' && declaredKind ? declaredKind : 'any';
        fileLive = rec;
        fileOk = sourceKind === 'any' || !itemKind || sourceKind === itemKind;
        if (!fileOk) continue;
        next ??= '';
      } else if (!transport && !recordOn(rec)) {
        if (visLink) continue; // keep the last text so the graphic can animate out
        next = '';
      }
      if (next === undefined) continue;
      if (!sameValue(l.data?.[field], next)) patch[field] = next;
    }

    if (fileLive) {
      show = fileOk && mediaVisible(fileLive);
      // Pause is playback control owned by the channel, not a linkable field: a source fed by its file follows it.
      const paused = fileLive.paused === true;
      if (!sameValue(l.data?.paused, paused)) patch.paused = paused;
    }
    if (visLink && linkValues.has(visLink.key)) {
      const on = !!resolveLink(linkValues.get(visLink.key), visLink.path);
      show = fileLive ? show && on : on;
    }

    if (Object.keys(patch).length) {
      await update(r.id, { key: l.key }, { data: patch, skipAnimation: true }).catch((err) => warn(`links ${l.key}: ${err.message}`));
    }
    if (show === true) await showSource(r, l);
    else if (show === false) await hideSource(r, l);
  }

  /** The loaded sources with a link that reads `key` (null: every linked source). */
  function* linkedSources(key = null) {
    for (const r of renderers.values()) {
      for (const l of [...r.layers]) {
        const links = r.links?.[l.key];
        if (links && (key == null || Object.values(links).some((link) => parseLink(link)?.key === key))) yield [r, l];
      }
    }
  }

  async function applyAllLinks() {
    for (const [r, l] of linkedSources()) await applySourceLinks(r, l);
  }

  // Changes of one key are applied in order; different keys do not wait for each other.
  const linkChains = new Map();
  function onLinkedKey(key, value) {
    const gone = value === undefined;
    if (gone) linkValues.delete(key);
    else linkValues.set(key, value);
    const run = async () => {
      for (const [r, l] of linkedSources(key)) {
        // A removed channel deletes its live record: take its sources off air rather than leave a picture
        // running with no surface (the links reattach if the channel comes back).
        if (gone && liveChannelOfLink(parseLink(key))) await hideSource(r, l);
        else await applySourceLinks(r, l);
      }
    };
    const next = (linkChains.get(key) ?? Promise.resolve()).then(run).catch((err) => warn(`links ${key}: ${err.message}`));
    linkChains.set(key, next);
  }

  /** Watch exactly the keys some link reads (called after every composition change). */
  function syncLinkWatches() {
    if (!linksLive) return;
    const wanted = new Set();
    for (const r of renderers.values()) for (const row of Object.values(r.links ?? {})) for (const link of Object.values(row)) {
      const p = parseLink(link);
      if (p) wanted.add(p.key);
    }
    for (const [key, off] of linkWatches) {
      if (wanted.has(key)) continue;
      off();
      linkWatches.delete(key);
      linkValues.delete(key);
    }
    for (const key of wanted) if (!linkWatches.has(key)) linkWatches.set(key, kv.watch(key, (_k, value) => onLinkedKey(key, value)));
  }


  /** Start following the linked keys (their current values apply at once). */
  function startLinks() {
    linksLive = true;
    syncLinkWatches();
  }
  function stopLinks() {
    linksLive = false;
    for (const off of linkWatches.values()) off();
    linkWatches.clear();
  }

  return {
    applySourceLinks,
    applyAllLinks,
    syncLinkWatches,
    startLinks,
    stopLinks,
  };
}
