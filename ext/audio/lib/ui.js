/**
 * What the audio panels share: the choice of desk and its state with the banner, writing a parameter, the scene menu, and the
 * strips' names and colors. Nothing here keeps state of its own.
 *
 * A panel shows one desk at a time. All it has of that desk is a view (`ctx.openView`) made for it, and another desk is another
 * view: no fader on the screen can move a strip of a desk that is not the one shown.
 */
import { idFrom } from '@studio/keyexpr';
import { schemaFor } from '@studio/schemas';
import { MAX_DB, METERING, OFF_DB, RACK, deskKey, formatDb, meterReader, stripLabel } from './model.js';

/** The make of a desk (the manifest's channel/audio type labels), or its type when there is no schema yet. */
export const makeLabel = (type) => schemaFor('channel/audio/x')?.schema?.properties?.type?.gddOptions?.labels?.[type] ?? type;

export const CSS = `
.wg { --wg-off:var(--text-faint); }
.wg-mute, .wg-solo { height:32px; border:1px solid var(--border); background:var(--header-2); color:var(--text-dim); font:700 11px/1 var(--sans); padding:0 4px; cursor:pointer; touch-action:manipulation; }
.wg-mute:focus-visible, .wg-solo:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.wg-mute:disabled, .wg-solo:disabled { opacity:.4; cursor:default; }
.wg-mute.on { background:var(--warn); color:var(--on-warn); border-color:var(--warn); }
.wg-mute.send.on { background:var(--text); color:var(--bg-deep); border-color:var(--text); }
.wg-mute.by { border-color:var(--warn); color:var(--warn); }
.wg-solo.on { background:var(--text); color:var(--bg-deep); border-color:var(--text); }
.wg-banners:empty, .wg [hidden] { display:none !important; }
`;

const PANEL_CSS = `
.wg-desk { height:100%; min-height:0; }
.wg-setup { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:10px; height:100%; overflow:auto; padding:16px; text-align:center; color:var(--text-dim); }
.wg-setup b { color:var(--text); }
.wg-setup form { display:flex; flex-wrap:wrap; align-items:end; justify-content:center; gap:8px; }
.wg-setup label { display:grid; gap:3px; font-size:11px; text-align:left; }
.wg-setup input { width:180px; height:32px; }
.wg-setup input[aria-invalid] { outline:1px solid var(--err); }
.wg-setup select, .wg-setup .sc-btn { height:32px; }
.wg-setup [role=alert]:empty { display:none; }
.wg-setup [role=alert] { color:var(--err-text); }
.wg-found { display:flex; flex-direction:column; gap:1px; }
.wg-desk[hidden], .wg-setup[hidden], .wg-setup [hidden] { display:none; }
`;

/** A drag the desk refuses says so once, not at every step. */
const COMPLAIN_MS = 3000;

/**
 * A panel of the desks there are: the header's choice of one with its menu (add, rename, address, remove), and `open(el, ctx, desk)`, the
 * panel for the one with that id. `followsSelection`: a strip picked in another panel brings its desk with it, for as long as the panel
 * is open; only the operator's own choice is kept in the layout.
 */
export function deskPanel(container, ctx, open, { followsSelection = false } = {}) {
  const { t } = ctx;
  ctx.ui.injectCss('audio-desks', PANEL_CSS);
  /** The desk of the strip that is picked. */
  const picked = () => (followsSelection && ctx.selection.get('audio').channel) || null;
  let id = picked() ?? ctx.state.get()?.channel ?? null;
  let view = null;
  let desks = null; // not read yet
  const body = ctx.ui.h('div', { class: 'wg-desk' });

  /** Another desk, and with it another view. */
  function show(next) {
    view?.dispose();
    id = next;
    view = id === null ? null : ctx.openView(body, (el, own) => open(el, own, id));
    picker.setValue(id);
  }
  const choose = (next) => {
    ctx.state.set({ channel: next });
    if (next !== id) show(next);
    setup.close();
  };
  const picker = ctx.ui.channelPicker(ctx, {
    ext: 'audio',
    value: id,
    onChange: choose,
    title: t('desk.choose'),
    menu: true,
    labels: { menu: t('desk.menu'), rename: t('desk.rename'), renamePrompt: t('desk.name'), remove: t('desk.remove') },
    addItems: () => [{ icon: 'plus', label: t('desk.add'), onClick: () => setup.add() }],
    menuAfter: ({ channel }) => (channel ? [{ icon: 'edit', label: t('desk.edit'), onClick: () => setup.edit(channel) }] : []),
  });
  const setup = deskSetup(ctx, { desks: () => desks?.list() ?? [], onDesk: choose, onChange: () => render() });
  container.append(body, setup.el);
  const render = () => {
    const shown = setup.open || (!!desks && ctx.backend.online && !desks.list().length);
    setup.show(shown);
    body.hidden = shown;
  };

  if (id !== null) show(id);
  const following = ctx.ui.followChannels(ctx, picker, {
    ext: 'audio',
    current: () => id,
    onSelect: (next) => {
      desks = following;
      show([picked(), ctx.state.get()?.channel].find((other) => other !== id && following.get(other)) ?? next);
      render();
    },
    onSettle: () => {
      const first = !desks;
      desks = following;
      if (first) follow(); // a strip picked while this panel was behind another one, and knew no desks
      render();
    },
  });
  ctx.backend.onChange(render);
  ctx.commands.context(() => ({ channel: id }));
  function follow() {
    const channel = picked();
    if (channel !== id && following.get(channel)) show(channel);
  }
  if (followsSelection) ctx.selection.on(follow);
  render();
}

/** What a desk is called until somebody calls it otherwise. */
const SHORT = { wing: 'WING', x32: 'X32', xair: 'X-Air', sq: 'SQ', playout: 'Playout' };

/**
 * The form in the place of a panel: another desk, or another address of one there is. A mix of this hub is pressed, a desk's make and
 * address typed, or found when they ask the network. `{ el, open, show(on), add(), edit(record), close() }`; `onDesk(id)` runs when it is
 * there, `onChange` when somebody opens or closes it; it also shows while there is no desk at all.
 */
function deskSetup(ctx, { desks, onDesk, onChange }) {
  const { h, Btn, Select } = ctx.ui;
  const { t } = ctx;
  let state = ''; // '', 'add' or 'edit'
  let edited = null; // the record
  /** An address is no prose: nothing corrects it, or begins it with a capital. */
  const field = (attrs) => {
    const input = h('input', { class: 'sc-input', type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: false, ...attrs });
    input.setAttribute('autocorrect', 'off'); // as a property it is a boolean, where there is one
    return input;
  };
  const error = h('div', { role: 'alert', id: `desk-error-${ctx.instanceId}` });
  const refuse = (text) => {
    error.textContent = text;
    if (!text) return address.removeAttribute('aria-invalid');
    address.setAttribute('aria-invalid', 'true');
    address.focus();
  };

  const typeSchema = schemaFor('channel/audio/x')?.schema?.properties?.type ?? {};
  const type = Select({ options: (typeSchema.enum ?? []).map((value) => ({ value, label: makeLabel(value) })), title: t('desk.type'), onChange: () => example() });
  type.name = 'type';
  const name = field({ name: 'name', maxlength: 40 });
  const address = field({ name: 'address', required: true, enterkeyhint: 'go', 'aria-describedby': error.id });
  address.addEventListener('input', () => refuse(''));
  const example = () => {
    address.placeholder = type.value === 'playout' ? 'main' : '192.168.1.62';
    name.placeholder = SHORT[type.value];
  };
  const naming = h('label', {}, t('desk.name'), name);
  const cancel = Btn({ label: t('desk.cancel'), onClick: () => close() });
  const form = h('form', {}, h('label', {}, t('desk.type'), type), h('label', {}, t('desk.address'), address), naming, h('button', { class: 'sc-btn sc-btn-primary', type: 'submit' }, t('desk.connect')), cancel);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    connect({ type: type.value, address: address.value.trim(), name: name.value.trim() || SHORT[type.value] });
  });
  example();

  /** The hub looks at the address before it takes the record, and says what is wrong with it. */
  async function connect({ type, address, name }) {
    const id = state === 'edit' ? edited.id : idFrom(name, desks().map((d) => d.id), { fallback: 'desk' });
    const last = desks().at(-1);
    try {
      if (state === 'edit') await ctx.kv.put(`channel/audio/${id}`, { type, address }, { merge: true });
      else await ctx.kv.put(`channel/audio/${id}`, { name, order: last ? (last.order ?? 0) + 1 : 0, type, address }, { create: true });
    } catch (err) {
      return refuse(err.message);
    }
    onDesk(id);
  }

  const press = (d) => Btn({ label: `${d.name || d.model} · ${d.model} · ${d.address}`, onClick: () => connect({ ...d, name: d.type === 'playout' ? `${SHORT.playout} ${d.name}` : d.name || SHORT[d.type] }) });
  const others = (found) => found.filter((d) => !desks().some((one) => one.type === d.type && one.address === d.address));
  /** The mixes of this hub: they are listed without a press, because nothing goes out on the network for them. */
  const here = h('div', { class: 'wg-found', hidden: true });
  const listHere = async () => {
    const { desks: mixes } = await ctx.bus.request('audio/@discover', { here: true }).catch(() => ({ desks: [] }));
    const rest = others(mixes);
    here.hidden = !rest.length;
    here.replaceChildren(t('desk.here'), ...rest.map(press));
  };
  const found = h('div', { class: 'wg-found', role: 'status' });
  const find = Btn({
    label: t('desk.find'),
    icon: 'search',
    title: t('desk.find.title'),
    onClick: async () => {
      find.disabled = true;
      found.replaceChildren(t('desk.finding'));
      try {
        const rest = others((await ctx.bus.request('audio/@discover', { network: true })).desks);
        found.replaceChildren(...(rest.length ? rest.map(press) : [t('desk.none')]));
      } catch (err) {
        found.replaceChildren(err.message);
      }
      find.disabled = false;
    },
  });
  const title = h('b', {}, t('desk.unset'));
  cancel.hidden = true;
  const el = h('div', { class: 'wg-setup', hidden: true }, title, here, t('desk.hint'), form, error, find, found);

  function draw(next, record = null) {
    state = next;
    edited = record;
    title.textContent = state === 'edit' ? t('desk.edit.title', { desk: record.name || record.id }) : state ? t('desk.add.title') : t('desk.unset');
    cancel.hidden = !state;
    naming.hidden = state === 'edit'; // the menu renames
    if (record?.type) type.value = record.type;
    address.value = record?.address ?? '';
    name.value = '';
    found.replaceChildren();
    refuse('');
    example();
    onChange();
    if (state) address.focus();
  }
  const close = () => state && draw('');
  return {
    el,
    get open() {
      return state !== '';
    },
    show(on) {
      if (el.hidden !== on) return;
      el.hidden = !on;
      if (on) listHere();
    },
    add: () => draw('add'),
    edit: (record) => draw('edit', record),
    close,
  };
}

/**
 * The desk `id`, followed: `{ id, el, key(param), get(param), watch(pattern, fn(param, value)), about, status, online, usable }`. Params are what
 * stands under the desk's keys (`ch/1/fader`). `el` holds the banner over the view's body, `about` what the desk has (null before it was
 * connected once), and `usable` is whether a set would reach it now. While it would not, controls are disabled, so nothing is asked
 * of an absent desk. `onAbout(before)` runs when it has other strips, or is another make by now; `before` is what it had.
 */
export function followDesk(ctx, id, onChange, onAbout = () => {}) {
  const { Banner, h } = ctx.ui;
  const { t } = ctx;
  const el = h('div', { class: 'wg-banners' });
  let status = {};
  let about = null;
  const base = deskKey(id, '');
  const desk = {
    id,
    el,
    key: (param) => base + param,
    get: (param) => ctx.kv.get(base + param),
    watch: (pattern, fn) => ctx.kv.watch(base + pattern, (key, value) => fn(key.slice(base.length), value)),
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
  let drawn = null; // the one `onAbout` knows
  const changed = ctx.ui.rafThrottle(() => { // never inside the caller's own setup
    const before = drawn;
    drawn = about;
    if (before !== about) onAbout(before);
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
  desk.watch('about', (_param, value) => {
    if (!value || JSON.stringify(value) === JSON.stringify(about)) return;
    about = value;
    changed();
  });
  desk.watch('status', (_param, value) => {
    status = value ?? {};
    update();
  });
  ctx.backend.onChange(update);
  return desk;
}

/**
 * Writes a desk's parameters, latest wins: `send(param, value)` has one request per parameter on its way and keeps only the newest value
 * behind it. Unlike kv.put it never waits for a lost connection to come back, because by then the level is an old one: a
 * set that cannot go now is dropped and said so. `busy(param)`: a value is on its way, so KV does not hold it yet.
 * `onSettled(param)` runs when nothing is any more: the control shows what KV holds then, also after a refusal.
 */
export function createWriter(ctx, desk, onSettled, { alone = false } = {}) {
  const slots = new Map(); // parameter → { waiting: [value] or [] }
  let complained = 0;
  async function run(param, slot) {
    while (slot.waiting.length) {
      const [value] = slot.waiting.splice(0);
      try {
        await (alone ? ctx.bus.request(desk.key('@alone'), { param, value }, { timeout: 4000 }) : ctx.bus.request(`set/${desk.key(param)}`, value, { timeout: 4000 }));
      } catch (err) {
        slot.waiting = [];
        if (performance.now() - complained > COMPLAIN_MS) {
          complained = performance.now();
          ctx.toast(ctx.t('refused', { error: err.message }), 'error');
        }
      }
    }
    slots.delete(param);
    onSettled(param);
  }
  return {
    busy: (param) => slots.has(param),
    send(param, value) {
      const slot = slots.get(param);
      if (slot) slot.waiting = [value];
      else {
        const fresh = { waiting: [value] };
        slots.set(param, fresh);
        run(param, fresh);
      }
    },
  };
}

/**
 * What this panel shows, kept in this browser over a reload. `ctx.state` belongs to the layout, which every station shares: one
 * musician's choice there would turn another's faders into a different mix. `desk`: one of its own for each desk.
 */
export function remembered(ctx, name, desk = null) {
  const key = ['studio.audio', name, ctx.instanceId, ...(desk ? [desk.id] : [])].join('.');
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

/** Follows the desk's meters, the strips' or the effect units', while the panel is visible: `onFrame(levelsOf)` at most once a frame, `levelsOf(kind, n)` in dB or null. */
export function watchMeters(ctx, desk, onFrame, metering = METERING.strips) {
  const token = desk.key(`${metering.watch}/${ctx.ui.viewId(ctx)}`);
  let read = null; // for what the desk had, `of`
  let of = null;
  ctx.ui.holdToken(ctx, () => token);
  ctx.bus.subscribe(desk.key(metering.stream), ctx.ui.rafThrottle((data) => {
    if (!data?.byteLength || !desk.about) return;
    if (of !== desk.about) read = meterReader((of = desk.about), metering);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    onFrame((kind, n) => read(view, kind, n));
  }));
}

/** The scene menu in the header, for a desk that has scenes: a recall asks for a second click, because a scene moves everything at once. */
export function sceneMenu(ctx, desk) {
  const { t } = ctx;
  let scenes = {};
  const run = (id, arg) => ctx.commands.run(`audio.${id}`, { channel: desk.id, ...arg });
  const items = () => {
    const list = scenes.list ?? [];
    const { min, max, names } = desk.about?.scenes ?? {};
    if (names !== false && !list.length) return [{ label: t('scenes.none'), disabled: true }];
    const twice = (name) => list.filter((s) => s.name === name).length > 1;
    return [
      { label: t('commands.sceneNext'), icon: 'chevronRight', confirm: true, onClick: () => run('sceneNext') },
      { label: t('commands.scenePrev'), icon: 'chevronLeft', confirm: true, onClick: () => run('scenePrev') },
      { group: t('scenes.recall') },
      ...list.map(({ index, name }) => ({ label: `${index}  ${name}`, active: index === scenes.index, confirm: true, onClick: () => run('sceneRecall', twice(name) ? { index } : { name }) })),
      ...(names === false ? [{ label: t('scenes.number'), icon: 'edit', onClick: () => setTimeout(() => askNumber(min, max)) }] : []),
    ];
  };
  /** A desk that does not tell its scenes' names: the number is typed, and that is as deliberate as a second click. */
  const askNumber = async (min, max) => {
    const text = await ctx.ui.promptPopover(menu.el, { label: t('scenes.number.label', { min, max }), okLabel: t('scenes.recall') });
    const index = Number(text);
    if (text?.trim() && Number.isInteger(index) && index >= min && index <= max) run('sceneRecall', { index });
  };
  const menu = ctx.header.addMenu({ icon: 'list', label: t('scenes'), title: t('scenes.title'), items });
  desk.watch('about', (_param, value) => (menu.el.hidden = !!value && !value.scenes));
  desk.watch('scenes', (_param, value) => {
    scenes = value ?? {};
    menu.setLabel(scenes.active || (scenes.index !== undefined && !scenes.list?.length ? t('scenes.active', { index: scenes.index }) : t('scenes')));
  });
  return menu;
}

/** `Kick`, or `CH 1` for a strip without a name; an effect unit is called by what it holds. */
export function stripTitle(desk, kind, n) {
  const held = desk.get(`${kind}/${n}/${kind === RACK ? 'model' : 'name'}`);
  return (kind === RACK && desk.get('about')?.effects?.names[held]) || held || stripLabel(kind, n);
}
/** Its code and its name, `CH 1 · Kick`; the code once for a strip without a name. */
export function stripName(desk, kind, n) {
  const [code, title] = [stripLabel(kind, n), stripTitle(desk, kind, n)];
  return title === code ? code : `${code} · ${title}`;
}
export const stripColor = (desk, kind, n) => desk.get('about')?.colors[desk.get(`${kind}/${n}/color`)] || 'var(--border-strong)';

/** A strip to be chosen among others: its name and color, pressed when it is chosen; `mark` is what it says then (its place). */
export function pickButton(ctx, desk, [kind, n], { on, mark = null, onPress }) {
  const { h } = ctx.ui;
  const [code, title] = [stripLabel(kind, n), stripTitle(desk, kind, n)];
  const el = h('button', { type: 'button', class: `wm-pick${on ? ' on' : ''}`, 'data-pick': `${kind}/${n}`, 'aria-pressed': String(on) }, h('b', {}, title), title === code ? null : h('small', {}, code), on && mark !== null ? h('i', {}, mark) : null);
  el.style.setProperty('--wm-c', stripColor(desk, kind, n));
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
