/**
 * Cue items and cue building, without the browser: shared by the Rundown panel (common.js) and the backend's
 * `rundown/@add` request, so a cue added from another panel is the same cue whether or not a Rundown panel is open.
 *
 * Extensions contribute cue items in their manifests (`"contributes": { "rundown.cue": … }`); cueItemsFrom turns
 * the contributions into items, cueFromDrop turns a payload naming one (`{ item, channel?, value?, title?,
 * actions? }`, ui-kit's cue drag/add payload) into a cue's `{ title?, actions }`.
 */
import { isValidKey, matchKey } from '@studio/keyexpr';
import { mediaRate } from '@studio/media-channel';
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
  const prefix = `${ext}/`;
  const order = (v) => {
    const n = Number(v?.order);
    return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
  };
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
 * An address may have more to choose: `audio/{channel}/{strip}/fader` with `targets: { strip: { titleKey?, pattern?, chunks?,
 * default?, names?, suggest? } }`. `chunks` is how many key chunks it takes (`ch/1` is 2), `pattern` what may be typed,
 * `suggest` the keys that exist (`audio/{channel}/{strip}/fader`) and `names` the keys that name them (a text, or a record with a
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
    const orderValue = Number(e.order);
    out.push({
      id: `${extension}.${id}`,
      extension,
      title: String(titleOf(e) ?? id),
      icon: typeof e.icon === 'string' && e.icon ? e.icon : 'actions',
      address: actions[0].key,
      actions,
      template: raw,
      targets,
      running: e.running && typeof e.running === 'object' ? e.running : null,
      transition: e.transition && typeof e.transition === 'object' ? e.transition : null, // how it takes a cue's way in (withTransition)
      clip: e.clip && typeof e.clip === 'object' ? e.clip : null, // { start, end, speed, position? }: the addresses of a clip's trim (clipOf)
      files: e.files && typeof e.files === 'object' ? e.files : null, // { in, folder }: where a file dropped to make this cue is stored
      hints,
      match,
      order: e.order != null && Number.isFinite(orderValue) ? orderValue : CUE_ORDER,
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

/** The registered cue item whose match covers an address (the most specific match), or null. */
export function cueItemFor(address, items) {
  const a = String(address ?? '').trim();
  if (!a) return null;
  const hits = (items ?? []).filter((item) => matchKey(item.match, chosenIn(item, a)));
  // An exact address beats a pattern; then the pattern with more literal chunks (`ograf/*/playlist/**` before
  // `ograf/**`); then the first in menu order.
  const literal = (item) => item.match.split('/').filter((x) => x !== '*' && x !== '**').length;
  return hits.find((item) => item.actions.some((e) => e.key === a)) ?? hits.reduce((best, item) => (!best || literal(item) > literal(best) ? item : best), null);
}

/**
 * What an action is for, read back from its address by the `{name}` parts its cue item declares (cues.js):
 * `{ item, base, targets: [{ name, at, chunks, value }] }`, `value` null while nothing is chosen; null for an action
 * whose item declares none. `base` is the address up to its last chunk: the item's actions under it (a graphic, its
 * data and its playing) go together.
 */
export function targetsOfAction(action, items) {
  const address = addressOfAction(action);
  const item = cueItemFor(address, items);
  const chunks = address.split('/');
  const targets = [];
  let at = 0;
  for (const part of String(item?.template[0]?.key ?? '').split('/').slice(0, -1)) {
    const name = /^\{(.+)\}$/.exec(part)?.[1];
    const unchosen = !!name && chunks[at] === part;
    const n = name && !unchosen ? (item.targets[name]?.chunks ?? 1) : 1;
    if (name) targets.push({ name, at, chunks: n, value: unchosen ? null : chunks.slice(at, at + n).join('/') });
    at += n;
  }
  return targets.length && chunks.length > at ? { item, base: chunks.slice(0, at).join('/'), targets } : null;
}

/** `actions` with the item's actions of one base (targetsOfAction) going to `value` in place of what `target` holds. */
export const moveTarget = (actions, { item, base }, target, value, items) =>
  actions.map((action) => {
    const address = addressOfAction(action);
    if (!address.startsWith(`${base}/`) || cueItemFor(address, items)?.id !== item.id) return action;
    const chunks = address.split('/');
    chunks.splice(target.at, target.chunks, ...value.split('/'));
    return { ...action, key: chunks.join('/') };
  });

/**
 * The actions an item adds to a cue that holds `taken` already. A target declared `unique` (the source of a graphic)
 * gets a free value (`cue-2`) when the cue has that item with its default: a second one would replace the first.
 */
export function newActions(item, taken, items) {
  const found = targetsOfAction(item.actions[0], items);
  const target = found?.targets.find(({ name, value }) => value != null && item.targets[name]?.unique === true);
  if (!target) return structuredClone(item.actions);
  const used = new Set((taken ?? []).map((action) => targetsOfAction(action, items)?.base).filter(Boolean));
  for (let n = 1; ; n++) {
    const actions = n === 1 ? structuredClone(item.actions) : moveTarget(item.actions, found, target, `${target.value}-${n}`, items);
    if (!used.has(targetsOfAction(actions[0], items)?.base)) return actions;
  }
}

/** A key template of an item's target as a pattern: `{name}` is what `chosen` ([{ name, value }]) holds, else a wildcard. */
export const keysOfTarget = (item, template, chosen = []) =>
  template.replace(/\{([\w-]+)\}/g, (_, name) => chosen.find((x) => x.name === name)?.value ?? Array(item.targets[name]?.chunks ?? 1).fill('*').join('/'));

/** A template (a text, or an object of them) with its `{name}` parts filled; a target that is a number (a layer) stands alone as one. */
const filled = (template, chosen) => {
  if (Array.isArray(template)) return template.map((x) => filled(x, chosen));
  if (template && typeof template === 'object') return Object.fromEntries(Object.entries(template).map(([k, x]) => [k, filled(x, chosen)]));
  if (typeof template !== 'string') return template;
  const whole = /^\{([\w-]+)\}$/.exec(template)?.[1];
  if (whole && whole !== 'channel' && /^\d+$/.test(chosen.get(whole) ?? '')) return Number(chosen.get(whole));
  return template.replace(TARGETS, (part, name) => chosen.get(name) ?? part);
};

/** Whether an address is the one an item's cue puts its content on (a channel's file), not another one it covers (its volume). */
const isTake = (item, address) => matchKey(keysOfTarget(item, item.template[0].key), chosenIn(item, address));

/** Whether an action comes in with its cue's transition: its item takes one (`transition` of the contribution). */
export function takesTransition(action, items) {
  const address = addressOfAction(action);
  const item = cueItemFor(address, items);
  return !!item?.transition && isTake(item, address);
}

/**
 * An action as it is sent when its cue comes in by `way` (`{ style, duration }`, ms), as its item declares it
 * (`transition: { address?, value?, styles? }`): the value gets a `transition: { style, duration }`. Where the value is
 * not an object (a file's address), `address` and `value` say what is sent in its place, `{value}` being the action's own.
 * `styles` are the owner's names for the ways in, where they differ. A value with a transition of its own keeps it, and
 * an action whose item takes none is sent as it is.
 */
export function withTransition(action, way, items) {
  if (!way || !takesTransition(action, items)) return action;
  const { item, targets } = targetsOfAction(action, items) ?? { item: cueItemFor(addressOfAction(action), items), targets: [] };
  const { address, value, styles } = item.transition;
  const transition = { ...way, style: styles?.[way.style] ?? way.style };
  const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!address) return isRecord(action.value) && !action.value.transition ? { ...action, value: { ...action.value, transition } } : action;
  if (action.value == null || action.value === '') return action;
  const chosen = new Map([...targets.map((x) => [x.name, x.value]), ['value', action.value]]);
  return { ...actionOf({ address: filled(address, chosen), value: filled(value, chosen) }), value: { ...filled(value, chosen), transition } };
}

/**
 * What a cue puts on air, as its items declare it (`running: { on, content, clock?, stop, pause?, next? }`): `[{ address, on,
 * content, clock, stop, pause, next, more }]` for each of them whose first action the cue has (a song, a graphic, a file; a volume alone puts nothing on
 * air). `on` and `content` are links (`<key>#<path>`): whether it is on, and what is there, which changes when something
 * else takes its place. `clock` is the record a clip's position is computed from and `stop` the action that takes it off
 * air. `next` is the action that takes it one step on (a verse, a bullet point), and its `more` the link that says whether
 * there is one (always, without it). `pause` is the address that pauses the clip while it is true. The addresses are filled with the targets of the cue's own action.
 */
export function onAirOf(cue, items) {
  const out = new Map(); // two actions on one place are one
  for (const action of cue?.actions ?? []) {
    const address = addressOfAction(action);
    const item = cueItemFor(address, items);
    if (!item?.running?.on || !item.running.content || !isTake(item, address)) continue;
    const targets = targetsOfAction(action, items)?.targets ?? [];
    if (targets.some(({ value }) => value == null)) continue; // nothing chosen: nothing is fired either
    const chosen = new Map(targets.map(({ name, value }) => [name, value]));
    const { on, content, clock, stop, pause, next } = item.running;
    const air = { address, on: filled(on, chosen), content: filled(content, chosen), clock: clock ? filled(clock, chosen) : null, stop: stop ? actionOf(filled(stop, chosen)) : null, pause: pause ? filled(pause, chosen) : null, next: next ? actionOf(filled({ value: null, ...next }, chosen)) : null, more: next?.more ? filled(next.more, chosen) : null };
    out.set(air.on, air);
  }
  return [...out.values()];
}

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
export const isValueMissing = (action, items = []) => action?.formula == null && hintFor(addressOfAction(action), items)?.required === true && !String(action?.value ?? '').trim();

const CLIP = { start: 0, end: 0, speed: 1 }; // what a clip has that sets nothing

/**
 * The clip that an action puts on, as its item declares it (`clip: { start, end, speed, position? }`, addresses): `{ keys, start, end,
 * speed, of }`: what the cue's own actions set (seconds; `end` 0 is the end of the file), and `of` their indexes, or null. A value
 * that is held or worked out is not the clip's own.
 */
export function clipOf(action, actions, items) {
  const address = addressOfAction(action);
  const item = cueItemFor(address, items);
  if (!item?.clip || !isTake(item, address)) return null;
  const targets = targetsOfAction(action, items)?.targets ?? [];
  if (targets.some(({ value }) => value == null)) return null;
  const keys = filled(item.clip, new Map(targets.map(({ name, value }) => [name, value])));
  const out = { keys, ...CLIP, of: [] };
  (actions ?? []).forEach((x, i) => {
    const name = Object.keys(CLIP).find((n) => keys[n] === addressOfAction(x));
    if (!name || x.op === 'hold' || x.formula != null || !Number.isFinite(x.value)) return;
    out[name] = x.value;
    out.of.push(i);
  });
  return out;
}

/** `actions` with `patch` ({ start?, end?, speed? }) set for the clip of the action at `i`: right after it, and gone where it is the default. */
export function withClip(actions, i, patch, items) {
  const clip = clipOf(actions[i], actions, items);
  if (!clip) return actions;
  const next = { ...clip, ...patch };
  const own = Object.keys(CLIP).filter((n) => next[n] !== CLIP[n]).map((n) => ({ op: 'set', key: clip.keys[n], value: next[n] }));
  return actions.flatMap((x, j) => (j === i ? [x, ...own] : clip.of.includes(j) ? [] : [x]));
}

/** How long the clip of a cue plays (seconds) when its file is `length` long: trimmed, at its speed. */
export function clipLength(cue, length, items) {
  const clip = (cue?.actions ?? []).map((action) => clipOf(action, cue.actions, items)).find(Boolean);
  if (!clip || !(length > 0)) return length || 0;
  const end = clip.end > clip.start ? Math.min(clip.end, length) : length;
  return Math.max(0, end - clip.start) / mediaRate(clip);
}

/** The value of a cue's first action a contributor marks `duration: "media"` (the file the cue plays), or null. */
export const mediaOfCue = (cue, items) => {
  for (const action of cue?.actions ?? []) {
    const v = action?.value;
    if (typeof v === 'string' && v.trim() && hintFor(addressOfAction(action), items)?.duration === 'media') return v.trim();
  }
  return null;
};
