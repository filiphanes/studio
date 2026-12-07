/**
 * Cue items and cue building, without the browser: shared by the Rundown panel (common.js) and the backend's
 * `rundown/add` request, so a cue added from another panel is the same cue whether or not a Rundown panel is open.
 *
 * Extensions contribute cue items in their manifests (`"contributes": { "rundown.cue": … }`); cueItemsFrom turns
 * the contributions into items, cueFromDrop turns a payload naming one (`{ item, channel?, value?, title?,
 * actions? }`, ui-kit's cue drag/add payload) into a cue's `{ title?, actions }`. Key checks are passed in
 * (public/keyexpr.js in Node, `@studio/keyexpr` in the browser): cueKit(isValidKey).
 */
import { makeAddressCheck, normalizeAddress } from './address.js';

const CUE_ORDER = 100;
const SHOWS = new Set(['value', 'file', 'leaf', 'percent']);

/** The address of an action ('' for a fresh action), in the slash grammar (a dotted address from before is read as one). */
export const addressOfAction = (action) => normalizeAddress(typeof action?.address === 'string' ? action.address.trim() : '');

/** A new cue id, unique in the list. */
export function newCueId(items = []) {
  const ids = new Set(items.map((x) => x?.id));
  let id;
  do id = `c-${Math.random().toString(36).slice(2, 8)}`;
  while (ids.has(id));
  return id;
}

/** The first channel of an extension (`channel/<ext>/<id>` records, by `order` then id), or null. */
export function firstChannel(channels, ext) {
  const prefix = `channel/${ext}/`;
  const order = (v) => (Number.isFinite(Number(v?.order)) ? Number(v.order) : Number.MAX_SAFE_INTEGER);
  const ids = [...channels].filter(([k]) => k.startsWith(prefix)).sort(([a, x], [b, y]) => order(x) - order(y) || a.localeCompare(b));
  return ids[0]?.[0].slice(prefix.length) ?? null;
}

export function cueKit(isValidKey) {
  const isValidAddress = makeAddressCheck(isValidKey);
  const actionOf = (e) => {
    const address = typeof e?.address === 'string' ? e.address.trim() : '';
    if (!isValidAddress(address)) return null;
    return Object.hasOwn(e, 'value') ? { address, value: e.value } : { address };
  };

  /**
   * How an action's value names its cue, as the contributor declares it on the action: `show` is
   * `value` (the value itself: a verse reference, a graphic id), `file` (the file name of a path or URL),
   * `leaf` (the file name without its extension: a song) or `percent` (a 0…1 level); `required: true` marks an
   * action that does nothing until its value is set; `duration: "media"` says the value is a media file URL whose
   * length is the cue's duration (unless the cue sets its own). `pattern` is the addresses the hint covers: the
   * action's own `match`, else its address with `{channel}` as a wildcard.
   */
  function hintOf(action) {
    const show = SHOWS.has(action?.show) ? action.show : null;
    const required = action?.required === true;
    const duration = action?.duration === 'media' ? 'media' : null;
    if (!show && !required && !duration) return null;
    const raw = typeof action?.match === 'string' && action.match.trim() ? action.match.trim() : String(action?.address ?? '').trim();
    const pattern = raw.replaceAll('{channel}', '*');
    return pattern && isValidKey(pattern, true) ? { pattern, show, required, duration } : null;
  }

  /**
   * Contributed cue items ([{ extension, id, icon?, address, value? | actions: [{ address, value, match?, show?,
   * required? }], match?, order? }]) → the items the Add menu and the cue lookups use. `{channel}` in an address is the contributor's first channel
   * (channelOf(ext)); an item whose extension has no channel yet is left out. The title is the contributor's locale
   * key `contributes.rundown.cue.<id>` in its own catalog (titleOf), else the id. `template` keeps the unfilled
   * actions, so a cue dropped from another panel can fill `{channel}` with the channel it was dragged from.
   */
  function cueItemsFrom(entries, { channelOf = () => null, titleOf = () => null } = {}) {
    const out = [];
    for (const e of entries) {
      const { extension, id } = e ?? {};
      if (!extension || !id) continue;
      const channel = channelOf(extension);
      const fill = (a) => (typeof a !== 'string' || !a.includes('{channel}') ? a : channel ? a.replaceAll('{channel}', channel) : null);
      const declared = Array.isArray(e.actions) ? e.actions : [e];
      const raw = declared.map((action) => {
        const address = typeof action?.address === 'string' ? action.address.trim() : '';
        return Object.hasOwn(action ?? {}, 'value') ? { address, value: action.value } : { address };
      });
      // A single-address item declares its hint on itself, next to `address`; its own `match` covers the item.
      const hints = (Array.isArray(e.actions) ? declared : [{ ...e, match: undefined }]).map(hintOf).filter(Boolean);
      const actions = raw.map((action) => actionOf({ ...action, address: fill(action.address) }));
      if (!actions.length || actions.some((action) => !action)) continue;
      const match = typeof e.match === 'string' && e.match.trim() ? fill(e.match.trim()) : actions[0].address;
      if (!match || !isValidKey(match, true)) continue;
      out.push({
        id: `${extension}.${id}`,
        extension,
        title: String(titleOf(e) ?? id),
        icon: typeof e.icon === 'string' && e.icon ? e.icon : 'actions',
        address: actions[0].address,
        actions,
        template: raw,
        hints,
        match,
        order: e.order != null && Number.isFinite(Number(e.order)) ? Number(e.order) : CUE_ORDER,
      });
    }
    out.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
    return out;
  }

  /**
   * The cue a drag & drop payload names (`{ item, channel?, value?, title?, actions? }`, see ui-kit's
   * `cueDrag`): the contributed cue item's actions, filled from the drop. `value` fills the item's first
   * empty action (the one the operator supplies: a playlist cue's file comes after its graphic), else its first;
   * `actions` replaces them verbatim. `{channel}` fills with the payload's channel (the one the
   * operator dragged from) or else the contributor's first channel, like the item's own addresses.
   * Null when the payload names no known item or nothing can be filled.
   */
  function cueFromDrop(payload, { items, channelOf = () => null } = {}) {
    const item = (items ?? []).find((x) => x.id === payload?.item) ?? null;
    if (!item) return null;
    const channel = String(payload?.channel ?? '').trim() || channelOf(item.extension);
    const fill = (a) => (typeof a !== 'string' || !a.includes('{channel}') ? a : channel ? a.replaceAll('{channel}', channel) : null);
    const build = (a) => actionOf({ ...a, address: fill(addressOfAction(a)) });
    const template = Array.isArray(item.template) && item.template.length ? item.template : item.actions;
    const slot = Math.max(0, template.findIndex((a) => a?.value === ''));
    const actions = (
      Array.isArray(payload?.actions) && payload.actions.length
        ? payload.actions.map(build)
        : template.map((a, i) => {
            const built = build(a);
            return built && i === slot && payload?.value != null ? { ...built, value: payload.value } : built;
          })
    ).filter(Boolean); // one that cannot be filled is left out
    if (!actions.length) return null;
    const title = typeof payload?.title === 'string' ? payload.title.trim().slice(0, 80) : '';
    return { ...(title ? { title } : {}), actions };
  }

  return { isValidAddress, cueItemsFrom, cueFromDrop };
}

/**
 * What cue items declare about an action's address (their `hints`): `hintFor(address, items)` is the first hint
 * whose pattern matches, `mediaOfCue(cue, items)` the value of the first action a contributor marks
 * `duration: "media"` (the file the cue plays), or null. matchKey is passed in (browser and Node resolve it
 * differently).
 */
export function hintsKit(matchKey) {
  const hintFor = (address, items) => {
    const a = String(address ?? '').trim();
    if (!a) return null;
    for (const item of items ?? []) for (const h of item.hints ?? []) if (matchKey(h.pattern, a)) return h;
    return null;
  };
  const mediaOfCue = (cue, items) => {
    for (const action of cue?.actions ?? []) {
      const v = action?.value;
      if (typeof v === 'string' && v.trim() && hintFor(addressOfAction(action), items)?.duration === 'media') return v.trim();
    }
    return null;
  };
  return { hintFor, mediaOfCue };
}
