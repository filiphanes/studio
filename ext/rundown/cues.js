/**
 * Cue items and cue building, without the browser: shared by the Rundown panel (common.js) and the backend's
 * `rundown/@add` request, so a cue added from another panel is the same cue whether or not a Rundown panel is open.
 *
 * Extensions contribute cue items in their manifests (`"contributes": { "rundown.cue": … }`); cueItemsFrom turns
 * the contributions into items, cueFromDrop turns a payload naming one (`{ item, channel?, value?, title?,
 * actions? }`, ui-kit's cue drag/add payload) into a cue's `{ title?, actions }`.
 */
import { isValidKey, matchKey } from '#keyexpr';
import { isValidAddress, normalizeAction, normalizeAddress, opOf } from './address.js';

export { newCueId } from './store.js';

const CUE_ORDER = 100;
const SHOWS = new Set(['value', 'file', 'leaf', 'percent']);

/** The address of an action ('' for a fresh action): its wire key (a legacy `address` is read as one). */
export const addressOfAction = (action) => {
  const a = normalizeAction(action);
  return typeof a?.key === 'string' ? a.key.trim() : '';
};

/** The channels of an extension (`channel/<ext>/<id>` records), by `order` then id: [{ id, name }]. */
export function channelsOf(channels, ext) {
  const prefix = `channel/${ext}/`;
  const order = (v) => (Number.isFinite(Number(v?.order)) ? Number(v.order) : Number.MAX_SAFE_INTEGER);
  return [...channels]
    .filter(([k]) => k.startsWith(prefix))
    .sort(([a, x], [b, y]) => order(x) - order(y) || a.localeCompare(b))
    .map(([k, v]) => ({ id: k.slice(prefix.length), name: String(v?.name || k.slice(prefix.length)) }));
}

/** The first channel of an extension, or null. */
export const firstChannel = (channels, ext) => channelsOf(channels, ext)[0]?.id ?? null;

const actionOf = (e) => {
  const n =
    typeof e?.key === 'string'
      ? normalizeAction({ op: e.op ?? opOf(e.key.trim()), key: e.key.trim(), ...(Object.hasOwn(e, 'value') ? { value: e.value } : {}) })
      : normalizeAction({ address: e?.address, value: e?.value });
  if (!isValidKey(n?.key)) return null; // it may still have a target to choose
  return Object.hasOwn(n, 'value') ? { op: n.op, key: n.key, value: n.value } : { op: n.op, key: n.key };
};

/** The `{name}` parts of an address: what a cue is for, chosen in the cue editor (`{channel}` is one of them). */
const TARGETS = /\{([\w-]+)\}/g;

/** An address with its channel and the targets that have a default; null when it needs a channel and there is none. */
const fillAddress = (address, channel, targets = {}) => {
  if (typeof address !== 'string') return address;
  if (address.includes('{channel}') && !channel) return null;
  return address.replace(TARGETS, (whole, name) => (name === 'channel' ? channel : (targets[name]?.default ?? whole)));
};

/**
 * How an action's value names its cue, as the contributor declares it on the action: `show` is
 * `value` (the value itself: a verse reference, a graphic id), `file` (the file name of a path or URL),
 * `leaf` (the file name without its extension: a song) or `percent` (a 0…1 level); `required: true` marks an
 * action that does nothing until its value is set; `duration: "media"` says the value is a media file URL whose
 * length is the cue's duration (unless the cue sets its own). `pattern` is the addresses the hint covers: the
 * action's own `match`, else its address with `{channel}` as a wildcard.
 */
function hintOf(action, targets) {
  const show = SHOWS.has(action?.show) ? action.show : null;
  const required = action?.required === true;
  const duration = action?.duration === 'media' ? 'media' : null;
  if (!show && !required && !duration) return null;
  const raw = typeof action?.match === 'string' && action.match.trim() ? action.match.trim() : String(action?.address ?? action?.key ?? '').trim();
  const pattern = normalizeAddress(raw.replace(TARGETS, (_, name) => Array(targets[name]?.chunks ?? 1).fill('*').join('/')));
  return pattern && isValidKey(pattern, true) ? { pattern, show, required, duration } : null;
}

/**
 * Contributed cue items ([{ extension, id, icon?, address, value? | actions: [{ address, value, match?, show?,
 * required? }], match?, order? }]) → the items the Add menu and the cue lookups use. `{channel}` in an address is the contributor's first channel
 * (channelOf(ext)); an item whose extension has no channel yet is left out. The title is the contributor's locale
 * key `contributes.rundown.cue.<id>` in its own catalog (titleOf), else the id. `template` keeps the unfilled
 * actions, so a cue dropped from another panel can fill `{channel}` with the channel it was dragged from.
 *
 * An address may have more to choose: `audio/{strip}/fader` with `targets: { strip: { titleKey?, pattern?, chunks?,
 * default?, names?, suggest? } }`. `chunks` is how many key chunks it takes (`ch/1` is 2), `pattern` what may be typed,
 * `suggest` the keys that exist (`audio/{strip}/fader`) and `names` the keys that name them (a text, or a record with a
 * `name`). Without a `default` a new cue has it unchosen: incomplete, and not fired.
 */
export function cueItemsFrom(entries, { channelOf = () => null, titleOf = () => null } = {}) {
  const out = [];
  for (const e of entries) {
    const { extension, id } = e ?? {};
    if (!extension || !id) continue;
    const channel = channelOf(extension);
    const targets = e.targets && typeof e.targets === 'object' ? e.targets : {};
    const fill = (a) => fillAddress(a, channel, targets);
    const declared = Array.isArray(e.actions) ? e.actions : [e];
    const raw = declared.map((action) => {
      const n = normalizeAction(action);
      if (!n || typeof n.key !== 'string') return { op: 'put', key: '' };
      return Object.hasOwn(n, 'value') ? { op: n.op, key: n.key, value: n.value } : { op: n.op, key: n.key };
    });
    // A single-address item declares its hint on itself, next to `address`; its own `match` covers the item.
    const hints = (Array.isArray(e.actions) ? declared : [{ ...e, match: undefined }]).map((action) => hintOf(action, targets)).filter(Boolean);
    const actions = raw.map((action) => actionOf({ ...action, key: fill(action.key) }));
    if (!actions.length || actions.some((action) => !action)) continue;
    const match = typeof e.match === 'string' && e.match.trim() ? normalizeAddress(fill(e.match.trim())) : actions[0].key;
    if (!match || !isValidKey(match, true)) continue;
    out.push({
      id: `${extension}.${id}`,
      extension,
      title: String(titleOf(e) ?? id),
      icon: typeof e.icon === 'string' && e.icon ? e.icon : 'actions',
      address: actions[0].key,
      actions,
      template: raw,
      targets,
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
export function cueFromDrop(payload, { items, channelOf = () => null } = {}) {
  const item = (items ?? []).find((x) => x.id === payload?.item) ?? null;
  if (!item) return null;
  const channel = String(payload?.channel ?? '').trim() || channelOf(item.extension);
  const fill = (a) => fillAddress(a, channel, item.targets);
  const build = (a) => {
    const n = normalizeAction(a);
    const key = fill(n?.key);
    return key && isValidKey(key) ? { ...n, key } : null;
  };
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

/** An address as `item` would have it chosen: each target still open stands for as many chunks as its value takes. */
export const chosenIn = (item, address) => address.replace(TARGETS, (_, name) => Array(item.targets?.[name]?.chunks ?? 1).fill('x').join('/'));

/** The first hint (cue items' `hints`) whose pattern matches an action's address, or null. */
export const hintFor = (address, items) => {
  const a = String(address ?? '').trim();
  if (!a) return null;
  for (const item of items ?? []) for (const h of item.hints ?? []) if (matchKey(h.pattern, chosenIn(item, a))) return h;
  return null;
};

/**
 * A cue action that cannot do anything yet: no address or an invalid one, or an action its contributor marks
 * `required` whose value is still empty (a song without a path, a graphic without an id). Shown as a warning
 * in both panels and by the show check, so a half-built cue is not mistaken for a working one.
 */
export function isActionIncomplete(action, items = []) {
  if (!action) return true;
  const a = addressOfAction(action);
  if (!isValidAddress(a)) return true;
  return isValueMissing(action, items);
}

/** Whether an action its contributor marks `required` has no value yet. */
export const isValueMissing = (action, items = []) => hintFor(addressOfAction(action), items)?.required === true && !String(action?.value ?? '').trim();

/** The value of a cue's first action a contributor marks `duration: "media"` (the file the cue plays), or null. */
export const mediaOfCue = (cue, items) => {
  for (const action of cue?.actions ?? []) {
    const v = action?.value;
    if (typeof v === 'string' && v.trim() && hintFor(addressOfAction(action), items)?.duration === 'media') return v.trim();
  }
  return null;
};
