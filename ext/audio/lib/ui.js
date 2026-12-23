/**
 * What the audio panels share: the desk's state with its banner and address, writing a parameter, the scene menu, and the
 * strips' names and colours. Every function takes the panel's ctx; nothing here keeps state of its own.
 */
import { MAKES, MAX_DB, METERING, OFF_DB, PREFIX, RACK, formatDb, meterReader, stripLabel } from './model.js';

export const CSS = `
.wg { --wg-off:var(--text-faint); }
.wg-setup { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:10px; flex:1; padding:16px; text-align:center; color:var(--text-dim); }
.wg-setup b { color:var(--text); }
.wg-setup form { display:flex; gap:1px; }
.wg-setup input { width:200px; height:32px; }
.wg-setup .sc-btn { height:32px; }
.wg-found { display:flex; flex-direction:column; gap:1px; }
.wg-mute, .wg-solo { height:32px; border:1px solid var(--border); background:var(--header-2); color:var(--text-dim); font:700 11px/1 var(--sans); padding:0 4px; cursor:pointer; touch-action:manipulation; }
.wg-mute:focus-visible, .wg-solo:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.wg-mute:disabled, .wg-solo:disabled { opacity:.4; cursor:default; }
.wg-mute.on { background:var(--warn); color:var(--on-warn); border-color:var(--warn); }
.wg-mute.send.on { background:var(--text); color:var(--bg-deep); border-color:var(--text); }
.wg-mute.by { border-color:var(--warn); color:var(--warn); }
.wg-solo.on { background:var(--text); color:var(--bg-deep); border-color:var(--text); }
.wg-banners:empty, .wg [hidden] { display:none !important; }
`;

/** A drag the desk refuses says so once, not at every step. */
const COMPLAIN_MS = 3000;

/**
 * Follows `audio/status` and `audio/desk`. `{ el, usable, status, about }`: `el` holds the banner over the panel's body, `about`
 * what the desk has (null before the first one was connected), and `usable` is whether a set would reach it now. While it
 * would not, controls are disabled, so nothing is asked of an absent desk. `onAbout` runs when it is another desk.
 */
export function followDesk(ctx, onChange, onAbout = () => {}) {
  const { Banner, h } = ctx.ui;
  const { t } = ctx;
  const el = h('div', { class: 'wg-banners' });
  let status = {};
  let about = null;
  const desk = {
    el,
    get about() {
      return about;
    },
    get status() {
      return status;
    },
    get online() {
      return ctx.backend.online && status.state === 'online';
    },
    get usable() {
      return desk.online && status.locked !== true;
    },
  };
  let shown = '';
  let another = false;
  const changed = ctx.ui.rafThrottle(() => { // never inside the caller's own setup
    if (another) onAbout();
    another = false;
    onChange();
  });
  const update = () => {
    const text = !ctx.backend.online
      ? t('desk.backend')
      : status.state === 'online'
        ? status.locked
          ? t('desk.locked')
          : ''
        : ['connecting', 'syncing'].includes(status.state)
          ? t(`desk.${status.state}`, { address: status.address })
          : status.state === 'offline'
            ? t('desk.offline', { address: status.address, error: status.error || '—' })
            : '';
    // A desk that does not answer is tried again and again; the banner says why, not each attempt.
    const next = status.state === 'connecting' && status.error ? t('desk.offline', { address: status.address, error: status.error }) : text;
    if (next !== shown) el.replaceChildren(...((shown = next) ? [Banner({ level: 'warn' }, next)] : []));
    changed();
  };
  ctx.kv.watch('audio/desk', (_key, value) => {
    if (!value || JSON.stringify(value) === JSON.stringify(about)) return;
    about = value;
    another = true;
    changed();
  });
  ctx.kv.watch('audio/status', (_key, value) => {
    status = value ?? {};
    update();
  });
  ctx.backend.onChange(update);
  return desk;
}

/** The header's settings menu: another desk. */
export function deskMenu(ctx, onEdit) {
  const { t } = ctx;
  ctx.header.addMenu({ icon: 'settings', title: t('desk.menu'), items: () => [{ label: t('desk.edit'), icon: 'edit', onClick: onEdit }] });
}

/**
 * The body of a panel while no desk is set, or while the operator chooses another: its make and address typed, or found when
 * they ask the network. `{ el, shown, edit() }`; `onChange` runs when it opens or closes.
 */
export function deskSetup(ctx, desk, onChange) {
  const { h, Btn, Select } = ctx.ui;
  const { t } = ctx;
  let editing = false;
  const show = (on) => {
    editing = on;
    onChange();
  };
  const connect = (type, address) => {
    ctx.kv.write('config/audio/desk', { type, address });
    show(false);
  };
  const type = Select({ options: Object.entries(MAKES).map(([value, label]) => ({ value, label })), title: t('desk.type') });
  const input = h('input', { class: 'sc-input', type: 'text', placeholder: '192.168.1.62', 'aria-label': t('desk.address'), autocomplete: 'off', spellcheck: false });
  const cancel = Btn({ label: t('desk.cancel'), onClick: () => show(false) });
  const form = h('form', {}, type, input, h('button', { class: 'sc-btn sc-btn-primary', type: 'submit' }, t('desk.connect')), cancel);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (input.value.trim() || editing) connect(type.value, input.value.trim());
  });
  const found = h('div', { class: 'wg-found', role: 'status' });
  const find = Btn({
    label: t('desk.find'),
    icon: 'search',
    title: t('desk.find.title'),
    onClick: async () => {
      find.disabled = true;
      found.replaceChildren(t('desk.finding'));
      try {
        const { desks } = await ctx.bus.request('audio/@discover', { network: true });
        found.replaceChildren(...(desks.length ? desks.map((d) => Btn({ label: `${d.name || d.model} · ${d.model} · ${d.address}`, onClick: () => connect(d.type, d.address) })) : [t('desk.none')]));
      } catch (err) {
        found.replaceChildren(err.message);
      }
      find.disabled = false;
    },
  });
  const title = h('b');
  const el = h('div', { class: 'wg-setup' }, title, t('desk.hint'), form, find, found);
  return {
    el,
    get shown() {
      const shown = editing || (ctx.backend.online && desk().status.state === 'unset');
      title.textContent = editing ? t('desk.edit') : t('desk.unset');
      cancel.hidden = !editing;
      el.hidden = !shown;
      return shown;
    },
    edit() {
      const held = ctx.kv.get('config/audio/desk') ?? {};
      if (held.type) type.value = held.type;
      input.value = held.address ?? '';
      show(true);
      input.focus();
    },
  };
}

/**
 * Writes parameters, latest wins: `send(key, value)` has one request per key on its way and keeps only the newest value
 * behind it. Unlike kv.set it never waits for a lost connection to come back, because by then the level is an old one: a
 * set that cannot go now is dropped and said so. `busy(key)`: a value is on its way, so KV does not hold it yet.
 * `onSettled(key)` runs when nothing is any more: the control shows what KV holds then, also after a refusal.
 */
export function createWriter(ctx, onSettled, { alone = false } = {}) {
  const slots = new Map(); // key → { waiting: [value] or [] }
  let complained = 0;
  async function run(key, slot) {
    while (slot.waiting.length) {
      const [value] = slot.waiting.splice(0);
      try {
        await (alone ? ctx.bus.request('audio/@alone', { key, value }, { timeout: 4000 }) : ctx.bus.request(`set/${key}`, value, { timeout: 4000 }));
      } catch (err) {
        slot.waiting = [];
        if (performance.now() - complained > COMPLAIN_MS) {
          complained = performance.now();
          ctx.toast(ctx.t('refused', { error: err.message }), 'error');
        }
      }
    }
    slots.delete(key);
    onSettled(key);
  }
  return {
    busy: (key) => slots.has(key),
    send(key, value) {
      const slot = slots.get(key);
      if (slot) slot.waiting = [value];
      else {
        const fresh = { waiting: [value] };
        slots.set(key, fresh);
        run(key, fresh);
      }
    },
  };
}

/**
 * What this panel shows, kept in this browser over a reload. `ctx.state` belongs to the layout, which every station shares: one
 * musician's choice there would turn another's faders into a different mix.
 */
export function remembered(ctx, name) {
  const key = `audio.${name}.${ctx.instanceId}`;
  let value = null;
  try {
    value = localStorage.getItem(key);
  } catch {
    /* private mode: kept for as long as the page is open */
  }
  return {
    get: () => value,
    set(next) {
      value = next;
      try {
        localStorage.setItem(key, next);
      } catch {
        /* private mode */
      }
    },
  };
}

/** This view of this station: a layout shown twice holds two tokens. */
export const viewId = (ctx) => `${ctx.instanceId}-${Math.random().toString(36).slice(2, 8)}`.replace(/[^\w-]/g, '-');

/** Holds the liveliness token `key()` names while the panel is visible: what the backend loads for its viewers. */
export function holdToken(ctx, key) {
  let held = null; // [key, release]
  const update = () => {
    const want = ctx.suspended ? null : key();
    if (held?.[0] === want) return;
    held?.[1]();
    held = want ? [want, ctx.bus.token(want)] : null;
  };
  ctx.onSuspend(update);
  ctx.addDisposer(() => held?.[1]());
  update();
  return update;
}

/** Follows the desk's meters, the strips' or the effect units', while the panel is visible: `onFrame(levelsOf)` at most once a frame, `levelsOf(kind, n)` in dB or null. */
export function watchMeters(ctx, desk, onFrame, metering = METERING.strips) {
  const token = `${metering.watch}/${viewId(ctx)}`;
  let read = null; // for the desk `of`
  let of = null;
  holdToken(ctx, () => token);
  ctx.bus.subscribe(metering.stream, ctx.ui.rafThrottle((data) => {
    if (!data?.byteLength || !desk.about) return;
    if (of !== desk.about) read = meterReader((of = desk.about), metering);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    onFrame((kind, n) => read(view, kind, n));
  }));
}

/** The scene menu in the header: recalls hold, because a scene moves everything at once. */
export function sceneMenu(ctx, desk) {
  const { t } = ctx;
  let scenes = {};
  const run = (id, arg) => ctx.commands.run(`audio.${id}`, arg);
  const items = () => {
    const list = scenes.list ?? [];
    const { min, max, names } = desk.about?.scenes ?? {};
    if (names !== false && !list.length) return [{ label: t('scenes.none'), disabled: true }];
    const twice = (name) => list.filter((s) => s.name === name).length > 1;
    return [
      { label: t('commands.sceneNext'), icon: 'chevronRight', hold: true, onClick: () => run('sceneNext') },
      { label: t('commands.scenePrevious'), icon: 'chevronLeft', hold: true, onClick: () => run('scenePrevious') },
      { group: t('scenes.hold') },
      ...list.map(({ index, name }) => ({ label: `${index}  ${name}`, active: index === scenes.index, hold: true, onClick: () => run('sceneRecall', twice(name) ? { index } : { name }) })),
      ...(names === false ? [{ label: t('scenes.number'), icon: 'edit', onClick: () => setTimeout(() => askNumber(min, max)) }] : []),
    ];
  };
  /** A desk that does not tell its scenes' names: the number is typed, and that is as deliberate as a hold. */
  const askNumber = async (min, max) => {
    const text = await ctx.ui.promptPopover(menu.el, { label: t('scenes.number.label', { min, max }), okLabel: t('scenes.recall') });
    const index = Number(text);
    if (text?.trim() && Number.isInteger(index) && index >= min && index <= max) run('sceneRecall', { index });
  };
  const menu = ctx.header.addMenu({ icon: 'list', label: t('scenes'), title: t('scenes.title'), items });
  ctx.kv.watch('audio/scenes', (_key, value) => {
    scenes = value ?? {};
    menu.setLabel(scenes.active || (scenes.index !== undefined && !scenes.list?.length ? t('scenes.active', { index: scenes.index }) : t('scenes')));
  });
  return menu;
}

/** `Kick`, or `CH 1` for a strip without a name; an effect unit is called by what it holds. */
export function stripTitle(ctx, kind, n) {
  const held = ctx.kv.get(`${PREFIX}${kind}/${n}/${kind === RACK ? 'model' : 'name'}`);
  return (kind === RACK && ctx.kv.get('audio/desk')?.effects?.names[held]) || held || stripLabel(kind, n);
}
/** Its code and its name, `CH 1 · Kick`; the code once for a strip without a name. */
export function stripName(ctx, kind, n) {
  const [code, title] = [stripLabel(kind, n), stripTitle(ctx, kind, n)];
  return title === code ? code : `${code} · ${title}`;
}
export const stripColour = (ctx, kind, n) => ctx.kv.get('audio/desk')?.colors[ctx.kv.get(`${PREFIX}${kind}/${n}/color`)] || 'var(--border-strong)';

/** A strip to be chosen among others: its name and colour, pressed when it is chosen; `mark` is what it says then (its place). */
export function pickButton(ctx, [kind, n], { on, mark = null, onPress }) {
  const { h } = ctx.ui;
  const [code, title] = [stripLabel(kind, n), stripTitle(ctx, kind, n)];
  const el = h('button', { type: 'button', class: `wm-pick${on ? ' on' : ''}`, 'data-pick': `${kind}/${n}`, 'aria-pressed': String(on) }, h('b', {}, title), title === code ? null : h('small', {}, code), on && mark !== null ? h('i', {}, mark) : null);
  el.style.setProperty('--wm-c', stripColour(ctx, kind, n));
  el.addEventListener('click', onPress);
  return el;
}

/**
 * A mute (or send) button that always says the state it shows, never the action: `labels.on` filled, `labels.by` outlined,
 * `labels.off`. A press asks for the opposite of what is shown, never for a toggle, so what the operator saw is what the
 * press meant.
 */
export function stateButton(ctx, { labels, title, onPress, tone = '' }) {
  const el = ctx.ui.h('button', { type: 'button', class: `wg-mute ${tone}`, title });
  let on = false;
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    onPress(!on);
  });
  return {
    el,
    /** `by`: silent because of a group or DCA, though not muted here. */
    set({ on: next, by = false, disabled = false }) {
      on = next;
      el.classList.toggle('on', on);
      el.classList.toggle('by', by && !on);
      el.setAttribute('aria-pressed', String(on));
      el.disabled = disabled;
      const text = on ? labels.on : by ? labels.by : labels.off;
      if (el.textContent !== text) el.textContent = text;
    },
  };
}

/** The dB readout under a fader: a press types an exact level. */
export function levelButton(ctx, { title, onLevel }) {
  const el = ctx.ui.h('button', { type: 'button', class: 'wg-db', title });
  let level = null;
  el.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (level === null) return;
    const text = await ctx.ui.promptPopover(el, { label: title, value: level <= -90 ? '-∞' : String(Math.round(level * 10) / 10) });
    const db = text === null ? null : /^\s*[-−]?(∞|oo|inf)\s*$/i.test(text) ? OFF_DB : Number(text.replace('−', '-').replace(',', '.').replace(/db/i, ''));
    if (text?.trim() && Number.isFinite(db) && db >= OFF_DB && db <= MAX_DB) onLevel(db);
  });
  return {
    el,
    set(db, disabled = false) {
      level = typeof db === 'number' ? db : null;
      const text = formatDb(level);
      if (el.textContent !== text) el.textContent = text;
      el.disabled = disabled;
    },
  };
}
