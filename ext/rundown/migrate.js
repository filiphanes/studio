/**
 * Cue effects: the address grammar, and the one-time conversion of rundowns saved before the state model.
 * Pure (no bus, no DOM): the engine, the panels and the tests share it.
 *
 *   <key>                  a parameter write (KV), e.g. lyrics.index 3 — the default
 *   $action.<ext>.<id>     run an operator action (a request; the value is its argument)
 *   $bus.<subject>         publish a message
 *
 * A list record carries `format: 2` once its effects use this grammar. Before it, a plain address was a bus
 * subject (often a command such as lyrics.cmd.load), `$KV.<bucket>.<key>` a KV write, and effects could be the
 * legacy `{ subject }` / `{ key }` forms. migrateList() converts such a list: known commands become the
 * parameters and actions that replaced them, anything else becomes `$bus.<subject>`.
 */
import { slugify } from '../ograf/keys.js';
import { FORMAT } from './address.js';

export { FORMAT };

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const fx = (address, value) => (value === undefined ? { address } : { address, value });
const num = (v) => (v == null || v === '' || typeof v === 'boolean' ? NaN : Number(v));
const bool = (v) => v === true || v === 1 || v === 'true' || v === '1' || v === 'on';
/** The plain value of a command payload: `{ value }`, `{ <field> }` or the payload itself. */
const plain = (v, ...fields) => {
  if (!isObj(v)) return v;
  for (const f of [...fields, 'value']) if (v[f] !== undefined) return v[f];
  return undefined;
};

/** One legacy bus command → the effects that replace it. */
export function mapSubject(subject, value) {
  const s = String(subject ?? '').trim();
  let m;
  // ── presenters: lyrics / bible ──
  if ((m = /^(lyrics|bible)\.cmd\.(next|prev|clear)$/.exec(s))) return [fx(`$action.${m[1]}.${m[2]}`)];
  if ((m = /^(lyrics|bible)\.cmd\.blank$/.exec(s))) return value == null || value === '' ? [fx(`$action.${m[1]}.blank`)] : [fx(`${m[1]}.blank`, bool(plain(value)))];
  if (s === 'lyrics.cmd.load') {
    const path = plain(value, 'path');
    const go = num(isObj(value) ? value.go : undefined);
    return [fx('lyrics.song', typeof path === 'string' ? path : ''), ...(Number.isFinite(go) ? [fx('lyrics.index', go)] : [])];
  }
  if (s === 'lyrics.cmd.go') {
    const i = num(plain(value, 'index'));
    return [fx('lyrics.index', Number.isFinite(i) ? i : 0)];
  }
  if (s === 'bible.cmd.ref') {
    const ref = plain(value, 'q', 'ref');
    const out = [];
    if (isObj(value) && typeof value.t === 'string' && value.t) out.push(fx('bible.translation', value.t));
    if (isObj(value) && typeof value.t2 === 'string' && value.t2) out.push(fx('bible.translation2', value.t2));
    out.push(fx('bible.ref', typeof ref === 'string' ? ref : ''));
    return out;
  }
  if (s === 'bible.cmd.translation') {
    if (!isObj(value)) return [fx('bible.translation', value == null ? '' : String(value))];
    const out = [];
    const t = value.t ?? value.value;
    if (t != null) out.push(fx('bible.translation', String(t)));
    if (value.t2 !== undefined) out.push(fx('bible.translation2', value.t2 == null ? null : String(value.t2)));
    return out.length ? out : [fx('$bus.bible.cmd.translation', value)];
  }
  // ── media channels ──
  if ((m = /^media\.([^.]+)\.cmd\.([A-Za-z]+)$/.exec(s))) {
    const [, ch, cmd] = m;
    const p = (name) => `media.${ch}.${name}`;
    switch (cmd) {
      case 'go': {
        const file = plain(value, 'file');
        return [fx(p('file'), typeof file === 'string' ? file : '')];
      }
      case 'play':
        return [fx(p('paused'), false)];
      case 'pause':
        return [fx(p('paused'), true)];
      case 'stop':
        return [fx(p('blank'), true)];
      case 'playPause':
      case 'restart':
        return [fx(`$action.media.${cmd}`, { channel: ch })];
      case 'seek': {
        const n = num(plain(value, 'position'));
        return [fx(p('position'), Number.isFinite(n) ? Math.max(0, n) : 0)];
      }
      case 'loop':
        return [fx(p('loop'), bool(plain(value)))];
      case 'volume':
      case 'speed':
      case 'duration': {
        const n = num(plain(value, cmd));
        return Number.isFinite(n) ? [fx(p(cmd), n)] : [fx(`$bus.${s}`, value)];
      }
      case 'trim': {
        const out = [];
        const start = num(isObj(value) ? (value.start ?? value.in) : undefined);
        const end = num(isObj(value) ? (value.end ?? value.out) : undefined);
        if (Number.isFinite(start)) out.push(fx(p('in'), Math.max(0, start)));
        if (Number.isFinite(end)) out.push(fx(p('out'), Math.max(0, end)));
        return out.length ? out : [fx(`$bus.${s}`, value)];
      }
    }
    return [fx(`$bus.${s}`, value)];
  }
  // ── DMX ──
  if ((m = /^dmx\.fader\.(\d+)$/.exec(s))) return [fx(`dmx.main.ch.${m[1]}`, Number.isFinite(num(plain(value))) ? num(plain(value)) : 0)];
  if (s === 'dmx.master') return [fx('dmx.main.master', Number.isFinite(num(plain(value))) ? num(plain(value)) : 1)];
  if (s === 'dmx.blackout') return value == null || value === '' ? [fx('$action.dmx.blackout')] : [fx('dmx.blackout', bool(plain(value)))];
  if (s === 'dmx.full' || s === 'dmx.clear') return [fx(`$action.${s}`)];
  // ── OGraf ──
  if (s === 'ograf.cmd.play') {
    const v = isObj(value) ? value : { graphic: value };
    const graphic = typeof v.graphic === 'string' ? v.graphic : typeof v.graphicId === 'string' ? v.graphicId : '';
    const r = typeof v.renderer === 'string' && v.renderer ? v.renderer : 'main';
    const key = typeof v.key === 'string' && v.key ? v.key : slugify(v.label || graphic || 'graphic');
    const base = `ograf.${r}.${key}`;
    const out = [fx(`${base}.graphic`, graphic)];
    if (Number.isInteger(num(v.layer))) out.push(fx(`${base}.layer`, num(v.layer)));
    for (const [field, x] of Object.entries(isObj(v.data) ? v.data : {})) if (/^[\w-]+$/.test(field)) out.push(fx(`${base}.data.${field}`, x));
    out.push(fx(`${base}.playing`, true));
    return out;
  }
  if (s === 'ograf.cmd.stop') {
    const v = isObj(value) ? value : { key: value };
    const r = typeof v.renderer === 'string' && v.renderer ? v.renderer : 'main';
    return typeof v.key === 'string' && v.key ? [fx(`ograf.${r}.${v.key}.playing`, false)] : [fx(`$bus.${s}`, value)];
  }
  if (s === 'ograf.cmd.stopAll' || s === 'ograf.cmd.clearAll') return [fx(`$action.ograf.${s.slice('ograf.cmd.'.length)}`)];
  // ── rundown's own commands (a cue that drives another cue) ──
  if ((m = /^rundown\.cmd\.(go|next|back|prev|reset)$/.exec(s))) return [fx(`$action.rundown.${{ next: 'go', prev: 'back' }[m[2]] ?? m[2]}`)];
  if (s === 'rundown.cmd.jump') return [fx('rundown.cue', plain(value, 'id', 'cue'))];
  return [fx(`$bus.${s}`, value)];
}

/** One effect of a list saved before `format: 2` → the effects that replace it. */
export function migrateEffect(effect) {
  if (!isObj(effect)) return [];
  const value = Object.hasOwn(effect, 'value') ? effect.value : undefined;
  if (typeof effect.address === 'string') {
    const a = effect.address.trim();
    if (!a) return [fx('', value === undefined ? null : value)];
    if (a.startsWith('$KV.')) return [fx(a.split('.').slice(2).join('.'), value === undefined ? null : value)];
    if (a.startsWith('$action.') || a.startsWith('$bus.')) return [fx(a, value)];
    return mapSubject(a, value);
  }
  if (typeof effect.key === 'string' && effect.key) return [fx(effect.key, value === undefined ? null : value)];
  if (typeof effect.subject === 'string' && effect.subject) return mapSubject(effect.subject, value);
  return [fx('', value === undefined ? null : value)];
}

/** The effects of a cue in the current grammar, whatever the list's format. */
export const effectsOf = (list, item) => {
  const effects = Array.isArray(item?.effects) ? item.effects : [];
  return list?.format === FORMAT ? effects : effects.flatMap(migrateEffect);
};

/** A list record in the current grammar: `{ list, changed }` (the input is never modified). */
export function migrateList(rec) {
  if (!isObj(rec) || rec.format === FORMAT) return { list: rec, changed: false };
  const items = Array.isArray(rec.items) ? rec.items : [];
  return {
    list: { ...rec, format: FORMAT, items: items.map((item) => (isObj(item) ? { ...item, effects: effectsOf(rec, item) } : item)) },
    changed: true,
  };
}
