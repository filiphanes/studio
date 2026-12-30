/**
 * Source-owned links: a field of a source follows any KV key (`ograf/<r>/<s>/link/<field>` =
 * "<kv key>[#<path>]"). The backend watches each linked key once and applies its values and visibility.
 *
 * Deliveries are coalesced: `onLinkedKey` only records the value and which sources read the key (an index kept
 * at link-write time, `linkChanged`), and one flush per frame applies the latest values once per source. A fader
 * drag at 60/s therefore costs one pass and one update per source per frame instead of one per delivery.
 */
import { isMediaTransport, mediaCarries, mediaItemKind, mediaVisible } from '@studio/media-channel';
import { parseLink, resolveLink } from '@studio/link';
import { liveChannelOfLink } from '../state.js';
import { sameValue } from './library.js';

/** Link bursts are applied once per frame: a value is at most one 60 Hz frame late, which is invisible. */
const FLUSH_MS = 16;

export function createLinks(ctx, og) {
  const { kv, warn } = ctx;
  const { graphics, play, renderers, setVisible, stop, update } = og;

  // ── source-owned links ───────────────────────────────────────────────
  // A link lives on the source key (`r.links[key][field] = "<kv key>#<path>"`, ./state.js) and names any KV
  // key: a presenter's live record (`lyrics/live#text`), a media channel (`media/program/live#file`) or a plain
  // value (`media/program/volume`). The backend watches every linked key once, applies the resolved values to the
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
  // key → Set<sourceId> ("rid\0sourceKey"), rebuilt when a link map changes (linkChanged), never per delivery.
  const linkIndex = new Map();
  let linksLive = false; // watches start once the composition is restored (startLinks)

  /** Whether a record says it is on air: a presenter's derived `visible` (records without one count as on). */
  const recordOn = (value) => !(value && typeof value === 'object' && !Array.isArray(value) && value.visible === false);

  const sourceId = (rid, key) => `${rid}\0${key}`;
  /** The current source a sourceId names (its layer may have been cleared since the index was built). */
  const resolveSource = (id) => {
    const at = id.indexOf('\0');
    const r = renderers.get(id.slice(0, at));
    if (!r) return null;
    const key = id.slice(at + 1);
    const l = r.layers.find((x) => x.key === key);
    return l ? { r, l } : null;
  };

  /**
   * Apply every link of one source from the current values of the linked keys. Text from a record that is off
   * air is cleared, unless the source has a `$visible` link (then the graphic animates out with its last text).
   * A link to a timed transport's file keeps the field ready, follows the transport's visibility and pause, and
   * only shows the source when its graphic can play the item's kind. Any channel live record counts (the
   * extension id is not media-specific); a record of that shape from a plain key counts too.
   *
   * The KV write (publish) and the renderer requests are started in this order before anything is awaited, so
   * overlapping deliveries still reach a renderer in value order (Zenoh preserves the order of one connection);
   * callers that await the result still see errors from it.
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
        const kind = typeof declaredKind === 'string' && declaredKind ? declaredKind : 'any';
        fileLive = rec;
        fileOk = kind === 'any' || !itemKind || kind === itemKind;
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
      if (!sameValue(l.data?.paused, fileLive.paused === true)) patch.paused = fileLive.paused === true;
      // So is the way into the file: it comes with the file, null for a cut.
      // A graphic counts in ms, as everything in OGraf.
      const way = fileLive.transition ? { ...fileLive.transition, duration: Math.round(Number(fileLive.transition.duration) * 1000) || 0 } : null;
      if (!sameValue(l.data?.fileTransition ?? null, way)) patch.fileTransition = way;
      // And what is played of it: the picture, the sound, or both (null).
      const { video, audio } = mediaCarries(fileLive);
      const stream = mediaItemKind(fileLive) !== 'video' || (video && audio) ? null : video ? 'video' : 'audio';
      if (!sameValue(l.data?.fileStream ?? null, stream)) patch.fileStream = stream;
    }
    if (visLink && linkValues.has(visLink.key)) {
      const on = !!resolveLink(linkValues.get(visLink.key), visLink.path);
      show = fileLive ? show && on : on;
    }

    const jobs = [];
    if (Object.keys(patch).length) {
      jobs.push(update(r.id, { key: l.key }, { data: patch, skipAnimation: true }).catch((err) => warn(`links ${l.key}: ${err.message}`)));
    }
    if (show === true) jobs.push(showSource(r, l));
    else if (show === false) jobs.push(hideSource(r, l));
    if (jobs.length) await Promise.all(jobs);
  }

  /** The loaded sources with a link that reads `key` (null: every linked source). */
  function* linkedSources(key = null) {
    if (key != null) {
      for (const id of linkIndex.get(key) ?? []) {
        const src = resolveSource(id);
        if (src) yield [src.r, src.l];
      }
      return;
    }
    for (const r of renderers.values()) {
      for (const l of r.layers) if (r.links?.[l.key]) yield [r, l];
    }
  }

  async function applyAllLinks() {
    for (const [r, l] of linkedSources()) await applySourceLinks(r, l);
  }

  // ── coalesced application ────────────────────────────────────────────
  // Deliveries of every linked key land in `linkValues` at once; the sources that read them are applied once on
  // the next frame with the latest value. A key removed in the burst is remembered so a removed channel's live
  // record still takes its sources off air (the links reattach if the channel comes back).
  const pending = new Map(); // sourceId → { gone: Set<removed kv key> } (values are read from linkValues at flush)
  let flushTimer = 0;

  function applyPending(id, entry) {
    const src = resolveSource(id);
    if (!src) return;
    if (entry.gone.size) {
      for (const key of entry.gone) if (!linkValues.has(key) && liveChannelOfLink(key)) return hideSource(src.r, src.l).catch((err) => warn(`links ${src.l.key}: ${err.message}`));
    }
    return applySourceLinks(src.r, src.l).catch((err) => warn(`links ${src.l.key}: ${err.message}`));
  }

  function flush() {
    flushTimer = 0;
    const batch = [...pending];
    pending.clear();
    for (const [id, entry] of batch) applyPending(id, entry);
  }

  function onLinkedKey(key, value) {
    if (value === undefined) linkValues.delete(key);
    else linkValues.set(key, value);
    const sources = linkIndex.get(key);
    if (sources) {
      for (const id of sources) {
        let entry = pending.get(id);
        if (!entry) pending.set(id, (entry = { gone: new Set() }));
        if (value === undefined) entry.gone.add(key);
      }
      if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
    }
  }

  // ── the index: linked key → sources, kept when a link map changes ────

  /** Rebuild one renderer's index entries (called after its `links` map changed). */
  function linkChanged(rid) {
    const r = renderers.get(rid);
    if (!r) return;
    const own = `${rid}\0`;
    for (const [key, sources] of linkIndex) {
      for (const id of [...sources]) if (id.startsWith(own)) sources.delete(id);
      if (!sources.size) linkIndex.delete(key);
    }
    for (const [s, row] of Object.entries(r.links ?? {})) {
      for (const link of Object.values(row ?? {})) {
        const p = parseLink(link);
        if (!p) continue;
        let sources = linkIndex.get(p.key);
        if (!sources) linkIndex.set(p.key, (sources = new Set()));
        sources.add(sourceId(rid, s));
      }
    }
    syncLinkWatches();
  }

  /** Watch exactly the keys some link reads (after every composition change, but O(linked keys), no scan). */
  function syncLinkWatches() {
    if (!linksLive) return;
    for (const [key, off] of linkWatches) {
      if (linkIndex.has(key)) continue;
      off();
      linkWatches.delete(key);
      linkValues.delete(key);
    }
    for (const key of linkIndex.keys()) if (!linkWatches.has(key)) linkWatches.set(key, kv.watch(key, (_k, value) => onLinkedKey(key, value)));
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
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = 0;
    pending.clear();
    linkValues.clear();
  }

  return {
    applySourceLinks,
    applyAllLinks,
    linkChanged,
    syncLinkWatches,
    startLinks,
    stopLinks,
  };
}
