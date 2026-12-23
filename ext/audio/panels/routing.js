/**
 * Desk routing: what every output of the desk gets, and the blocks behind its inputs. A wrong patch is heard by the whole
 * room, so nothing here is sent as it is chosen: choices are kept beside what the desk has, and one hold sends them all
 * (`audio/@apply`), which another takes back.
 */
export const icon = 'arrowLeftRight'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { patchesOf, stripLabel } from '../lib/model.js';
import { SOURCES, choicesOf, following, isSet, socketsOf, sourceOf } from '../lib/patch.js';
import { injectStripCss } from '../lib/strip.js';
import { deskMenu, deskSetup, followDesk, remembered, stripTitle } from '../lib/ui.js';
import { openUnit, unitForm } from '../lib/unit.js';

const CSS = `
.wr { flex:1; min-height:0; display:flex; flex-direction:column; gap:1px; background:var(--border); container-type:inline-size; }
.wr-tabs { flex:none; display:flex; flex-wrap:wrap; gap:1px; }
.wr-tabs button { flex:1 0 auto; min-height:36px; padding:0 10px; border:0; background:var(--panel); color:var(--text); font:600 12px/1 var(--sans); cursor:pointer; touch-action:manipulation; }
.wr-tabs button.on { background:var(--accent-fill); }
.wr-tabs i { margin-left:6px; font:700 11px/1 var(--mono); font-style:normal; color:var(--warn); }
.wr-main { flex:1; min-height:0; display:grid; grid-template-columns:minmax(0, 5fr) minmax(0, 6fr); gap:1px; }
.wr-list, .wr-pick { min-height:0; overflow:auto; background:var(--panel); }
.wr-main.bare { grid-template-columns:minmax(0, 1fr); }
@container (max-width:560px) { .wr-main { grid-template-columns:minmax(0, 1fr); grid-template-rows:minmax(0, 1fr) minmax(0, 1fr); } .wr-main.bare { grid-template-rows:minmax(0, 1fr); } }
.wr-to { display:grid; grid-template-columns:minmax(28px, auto) minmax(0, 1fr) auto; gap:1px 8px; align-items:center; width:100%; min-height:40px; padding:3px 8px; border:0; border-left:4px solid transparent; border-bottom:1px solid var(--border); background:none; color:var(--text); text-align:left; cursor:pointer; touch-action:manipulation; }
.wr-to > * { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.wr-to b { font:700 12px/1.2 var(--mono); color:var(--text-dim); }
.wr-to span { font:600 12.5px/1.2 var(--sans); }
.wr-to small { font:10px/1.2 var(--sans); color:var(--text-dim); }
.wr-to small.was { grid-column:2 / -1; color:var(--warn); }
.wr-to.off span { color:var(--text-faint); }
.wr-to.new { border-left-color:var(--warn); }
.wr-to.on { background:var(--accent-fill); }
.wr-to.on b, .wr-to.on small, .wr-tabs .on i { color:inherit; }
.wr-list.titled .wr-to { grid-template-columns:minmax(0, 150px) minmax(0, 1fr) auto; }
.wr-whole { padding:0 8px 6px; border-left:4px solid transparent; border-bottom:1px solid var(--border); font-size:11px; color:var(--text-dim); }
.wr-whole.new { border-left-color:var(--warn); }
.wr-whole:not(.new) .was { display:none; }
.wr-whole .was { color:var(--warn); }
.wr button:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.wr-title { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-height:36px; padding:4px 8px; }
.wr-title b { flex:1; }
.wr-title .sc-btn { min-height:32px; }
.wr-pick .wm-picks { padding:6px; }
.wr-foot { flex:none; display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:6px; background:var(--panel); }
.wr-foot .sc-btn { min-height:40px; }
.wr-foot [role=status] { flex:1 1 200px; font-size:12px; }
`;
const APPLY_TIMEOUT_MS = 20_000;

export function mount(container, ctx) {
  const { h, Btn, Empty, holdable, rafThrottle } = ctx.ui;
  const { t } = ctx;
  injectStripCss(ctx);
  ctx.ui.injectCss('audio-routing', CSS);

  const staged = new Map(); // `patch/1` → Map(leaf → value) chosen and not sent
  let undo = null; // { id, values }
  let busy = false;
  let socket = null;
  let group = ''; // of the sources on show
  let forms = []; // the patch's own switch, the socket's other settings
  let drawn = {};

  const tabs = h('div', { class: 'wr-tabs', role: 'group', 'aria-label': t('routing.patches') });
  const switches = h('div');
  const switched = h('div', { class: 'was' });
  const whole = h('div', { class: 'wr-whole' }, switches, t('routing.alt'), switched);
  const rows = h('div');
  const title = h('b');
  const down = Btn({ label: t('routing.down'), icon: 'arrowDown', title: t('routing.down.title'), onClick: () => stage(following(desk.about, unit.def, get, socket)) });
  const more = h('div');
  const groups = h('div', { class: 'wr-tabs', role: 'group', 'aria-label': t('routing.sources') });
  const picks = h('div', { class: 'wm-picks' });
  const loading = Empty(t('routing.loading'));
  const picker = h('div', { class: 'wr-pick' }, h('div', { class: 'wr-title' }, title, down), more, groups, picks);
  const left = h('div', { class: 'wr-list' }, loading, whole, rows);
  const both = h('div', { class: 'wr-main' }, left, picker);
  const apply = holdable(h('button', { type: 'button', class: 'sc-btn sc-btn-primary', 'data-apply': '' }), { onConfirm: () => send(id(), Object.fromEntries(chosen())) });
  const discard = Btn({ label: t('routing.discard'), icon: 'close', onClick: () => (chosen().clear(), render()) });
  const back = holdable(h('button', { type: 'button', class: 'sc-btn', 'data-undo': '' }), { onConfirm: () => undo && send(undo.id, undo.values, true) });
  const status = h('span', { role: 'status' });
  const main = h('div', { class: 'wr' }, tabs, both, h('div', { class: 'wr-foot' }, apply, discard, back, status));
  const none = Empty(t('routing.none'));

  const desk = followDesk(ctx, () => render(), () => {
    unit.reset();
    staged.clear();
    undo = null;
    socket = null;
    status.textContent = '';
    follow();
  });
  const setup = deskSetup(ctx, () => desk, () => render());
  container.append(h('div', { class: 'wg sc-view' }, desk.el, main, none, setup.el));
  const unit = openUnit(ctx, desk, { onDef: () => build(), onChange: () => draw(), also: /^audio\/\w+\/\d+\/name$/ });
  ctx.header.addSpacer();
  deskMenu(ctx, () => setup.edit());

  const nameOf = (patch) => t(`patch.${desk.about.patches[patch.split('/')[1] - 1]}`);
  const id = () => unit.at.join('/');
  const chosen = () => staged.get(id()) ?? staged.set(id(), new Map()).get(id());
  const get = (leaf) => chosen().get(leaf) ?? unit.get(leaf);
  const socketOf = (leaf) => leaf.split('/')[1] ?? ''; // of `alt`, the patch itself
  const isSource = (leaf) => SOURCES.includes(leaf.split('/')[2]);

  function stage(values) {
    for (const [leaf, value] of Object.entries(values)) chosen().set(leaf, value);
    status.textContent = '';
    render();
  }
  /** What the desk has by now is no choice any more; a group and its number stay together, since either alone means another source. */
  function settle() {
    const list = chosen();
    const differs = (leaf) => list.get(leaf) !== unit.get(leaf);
    for (const leaf of [...list.keys()]) {
      const mates = isSource(leaf) ? SOURCES.map((name) => `to/${socketOf(leaf)}/${name}`).filter((one) => list.has(one)) : [leaf];
      if (!mates.some(differs)) for (const one of mates) list.delete(one);
    }
  }
  /** The forms work on what is chosen, not on the desk. */
  const draft = {
    get def() {
      return unit.def;
    },
    get usable() {
      return unit.usable && !busy;
    },
    get: (leaf) => get(leaf),
    send: (leaf, value) => stage({ [leaf]: value }),
    busy: () => false,
    draw: () => draw(),
  };

  async function send(patch, values, undoing = false) {
    if (busy || !Object.keys(values).length) return;
    busy = true;
    status.textContent = '';
    render();
    try {
      const { refused, before } = await ctx.bus.request('audio/@apply', { strip: patch, values }, { timeout: APPLY_TIMEOUT_MS });
      if (undoing) undo = null;
      else {
        undo = { id: patch, values: before };
        staged.delete(patch);
      }
      const list = [...new Set(refused.map((leaf) => labelOf(socketOf(leaf)) || t('param.alt')))];
      status.textContent = [t(undoing ? 'routing.undone' : 'routing.done', { patch: nameOf(patch) }), list.length ? t('copy.refused', { list: list.join(', ') }) : ''].join(' ').trim();
    } catch (err) {
      status.textContent = t('copy.failed', { error: err.message });
    }
    busy = false;
    render();
  }

  const labelOf = (to) => unit.def?.[`to/${to}/source`]?.title ?? to;
  const sourceName = ({ text, strip, side }) => (strip ? `${stripTitle(ctx, ...strip)}${side && ` ${side}`}` : text);
  const sockets = () => (unit.def ? socketsOf(unit.def).filter(([to]) => sourceOf(desk.about, unit.get, to)) : []);

  function build() {
    socket = null;
    drawn = {};
    render();
  }
  function open(to) {
    socket = to;
    for (const { form } of forms) form.dispose();
    const rest = (socketsOf(unit.def).find(([one]) => one === to)?.[1] ?? []).filter((name) => !SOURCES.includes(name)).map((name) => `to/${to}/${name}`);
    forms = [['alt'].filter((leaf) => unit.def[leaf]), rest].map((leaves, i) => ({ leaves, host: [switches, more][i] })).filter(({ leaves, host }) => (host.replaceChildren(), leaves.length)).map(({ leaves, host }) => {
      const form = unitForm(ctx, draft, leaves);
      host.append(form.el);
      return { form };
    });
    group = to ? (choicesOf(desk.about, unit.def, to).find((g) => g.items.some((item) => isSet(get, item)))?.id ?? '') : '';
  }

  /** Buttons in `host`, drawn again only when `list` differs, with the focus kept: `list` items are { key, … }. */
  function buttons(host, name, list, make) {
    const now = JSON.stringify(list);
    if (drawn[name] === now) return;
    drawn[name] = now;
    const focused = host.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    host.replaceChildren(
      ...list.map((item) => {
        const el = make(item);
        el.dataset.key = item.key;
        el.setAttribute('aria-pressed', String(item.on));
        el.classList.toggle('on', item.on);
        return el;
      }),
    );
    if (focused !== null) [...host.children].find((el) => el.dataset.key === focused)?.focus();
  }
  const button = (cls, onClick, ...children) => {
    const el = h('button', { type: 'button', class: cls }, ...children);
    el.addEventListener('click', onClick);
    return el;
  };

  function drawSockets(list) {
    const extras = (read, to, names) => {
      const at = (name) => (names.includes(name) ? read(`to/${to}/${name}`) : undefined);
      return [at('tap'), at('invert') && t('routing.inverted'), at('delayOn') && `${at('delay')} ms`].filter(Boolean).join(' · ');
    };
    left.classList.toggle('titled', list.some(([to]) => labelOf(to) !== to));
    buttons(
      rows,
      'rows',
      list.map(([to, names]) => {
        const [now, was] = [get, unit.get].map((read) => sourceOf(desk.about, read, to));
        const [small, smallWas] = [get, unit.get].map((read) => extras(read, to, names));
        const changed = names.some((name) => chosen().has(`to/${to}/${name}`));
        return { key: to, label: labelOf(to), on: to === socket, source: sourceName(now), strip: now.strip && stripLabel(...now.strip), off: now.text === 'OFF', extras: small, was: changed ? [sourceName(was), small !== smallWas && smallWas].filter(Boolean).join(' · ') : null };
      }),
      ({ key, label, source, strip, off, extras: small, was }) =>
        button(`wr-to${off ? ' off' : ''}${was !== null ? ' new' : ''}`, () => (open(key), render()), h('b', {}, label), h('span', {}, source, strip && !source.startsWith(strip) ? h('small', {}, `  ${strip}`) : null), h('small', {}, small), was !== null ? h('small', { class: 'was' }, t('routing.was', { source: was })) : null),
    );
  }

  function drawPicker() {
    const choices = choicesOf(desk.about, unit.def, socket);
    if (!choices.some((g) => g.id === group)) group = '';
    title.textContent = t('routing.to', { patch: nameOf(id()), socket: labelOf(socket) });
    down.disabled = !Object.keys(following(desk.about, unit.def, get, socket)).length;
    buttons(groups, 'groups', choices.map((g) => ({ key: g.id, on: g.id === group })), ({ key }) => button('', () => ((group = key), render()), key || t('routing.general')));
    const { items } = choices.find((g) => g.id === group);
    buttons(
      picks,
      'picks',
      items.map((item) => {
        const [name, code] = [sourceName(item), item.strip ? stripLabel(...item.strip) : ''];
        return { key: item.text, on: isSet(get, item), name, small: name.startsWith(code) ? '' : code, set: item.set };
      }),
      ({ name, small, set }) => button('wm-pick', () => stage(set), h('b', {}, name), h('small', {}, small)),
    );
  }

  const last = remembered(ctx, 'patch');
  function use(next) {
    if (!unit.use(next)) return;
    last.set(next.join('/'));
    render();
  }

  function render() {
    const patches = patchesOf(desk.about);
    none.hidden = setup.shown || !desk.about || patches.length > 0;
    main.hidden = setup.shown || !patches.length;
    if (!unit.at || !patches.length) return;
    if (unit.def) settle();
    buttons(
      tabs,
      'tabs',
      patches.map((s) => ({ key: s.join('/'), on: s.join('/') === id(), count: new Set([...(staged.get(s.join('/')) ?? new Map()).keys()].map(socketOf)).size })),
      ({ key, count }) => button('', () => use(key.split('/').map((part, i) => (i ? Number(part) : part))), nameOf(key), count ? h('i', {}, count) : null),
    );
    const list = sockets();
    loading.hidden = !!unit.def;
    if (unit.def && !drawn.open) {
      drawn.open = true;
      open(list[0]?.[0] ?? null);
    }
    if (socket === null && list.length) open(list[0][0]); // its values came after the definitions
    rows.hidden = !unit.def;
    whole.hidden = !unit.def?.alt;
    whole.classList.toggle('new', chosen().has('alt'));
    switched.textContent = t('routing.was', { source: t(unit.get('alt') ? 'on' : 'off') });
    picker.hidden = !unit.def || socket === null;
    both.classList.toggle('bare', picker.hidden);
    picker.inert = whole.inert = !draft.usable; // the list can still be read
    if (unit.def) drawSockets(list);
    if (!picker.hidden) drawPicker();
    for (const { form } of forms) form.update();

    const count = new Set([...chosen().keys()].map(socketOf)).size;
    apply.hidden = discard.hidden = !count;
    apply.textContent = t('routing.apply', { count });
    apply.disabled = back.disabled = !draft.usable;
    back.hidden = !undo;
    if (undo) back.textContent = t('routing.undo', { patch: nameOf(undo.id) });
  }
  const draw = rafThrottle(render);
  ctx.addDisposer(() => forms.forEach(({ form }) => form.dispose()));

  function follow() {
    const all = patchesOf(desk.about);
    const next = all.find((s) => s.join('/') === last.get()) ?? all[0];
    if (next) use(next);
  }
  follow();
}
