/**
 * Desk mixer: one bank of the desk's strips as faders, and the main fader always beside them.
 *
 * Everything shown is KV (`audio/<desk>/**`), which holds what the desk reported; a control writes its key and shows what comes
 * back. With a send target chosen (Sends on fader), every fader and its button are that bus's send of the strip, the pinned
 * fader is the target's own, and the whole panel says so: the same movement now changes another mix. Changing the bank or
 * the target lets go of every held fader first.
 *
 * Banks are the desk's own strips by kind, after the layers made here (lib/layers.js): any strips in any order. A layer that
 * feeds a bus sets that send, and its menu hands it to a musician's device as a page of its own (panels/mix.js).
 *
 * The bank of VCAs is ours on every desk (lib/vca.js); a press on the name of one shows who is in it.
 *
 * Another desk is another view (lib/ui.js): two of these panels side by side are two desks at once.
 *
 * Pressing a strip's name selects it (`{ kind: 'audio.strip', channel: <desk>, id: 'ch/1' }`); the Channel panel follows.
 */
export const icon = 'faders'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { deleteLayer, followLayers, isMonitor, storeLayer } from '../lib/layers.js';
import { LABELS, VCA, abilityOf, hasStrip, parseStrip, sendOf, stripLabel, stripsOf } from '../lib/model.js';
import { SHARE_CSS, shareMix } from '../lib/share.js';
import { createStrip, injectStripCss } from '../lib/strip.js';
import { vcaEditor } from '../lib/vca-edit.js';
import { createWriter, deskPanel, followDesk, pickButton, remembered, sceneMenu, stripColor, stripName, watchMeters } from '../lib/ui.js';

/** Faders one screen holds; a kind with more is cut into banks. */
const BANK = 16;

/** The desk's strips as banks: { id, label, strips }. Mute groups have no fader, and the matrices sit with the mains. */
function deskBanks(about) {
  const banks = [];
  for (const kind of Object.keys(LABELS)) {
    const strips = stripsOf(about).filter(([k]) => k === kind);
    if (!strips.length || kind === 'mgrp') continue;
    const label = LABELS[kind];
    if (kind === 'mtx') banks.at(-1).strips.push(...strips);
    else if (strips.length <= BANK) banks.push({ id: kind, label, strips });
    else for (let at = 0; at < strips.length; at += BANK) banks.push({ id: `${kind}${at / BANK + 1}`, label: `${strips[at][1]}–${strips[Math.min(strips.length, at + BANK) - 1][1]}`, strips: strips.slice(at, at + BANK) });
  }
  return banks;
}

const MIXER_CSS = `
.wm-target { flex:none; padding:6px 8px; border-left:4px solid var(--wm-to); background:var(--header-2); color:var(--text); font:700 12px/1.2 var(--sans); }
.wm-edit { flex:1; min-height:0; overflow:auto; padding:0 6px 8px; }
.wm-edit header { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:6px 0; }
.wm-edit header .sc-btn { height:32px; }
.wm-edit header .sc-btn.on { background:var(--accent-fill); }
.wm-edit header select, .wm-edit header input { height:32px; }
.wm-edit header input { flex:0 1 200px; width:200px; min-width:0; }
`;

export function mount(container, ctx) {
  deskPanel(container, ctx, openDesk);
}

function openDesk(container, ctx, deskId) {
  const { h, Btn, Empty, Select, rafThrottle } = ctx.ui;
  const { t } = ctx;
  injectStripCss(ctx);
  ctx.ui.injectCss('audio-mixer', MIXER_CSS + SHARE_CSS);

  let layers = null; // { desk, id, layer: true, label, strips, to }; null until they are read
  let banks = [];
  let bank = null;
  let target = null; // [kind, n] of the send target, or null for the main mix: after a reload, whatever the bank says
  let editing = false; // the layer `bank` is being put together
  let views = [];
  const byParam = new Map(); // parameter → the strips it shows in

  const banner = h('div', { class: 'wm-target', role: 'status', hidden: true });
  const strips = h('div', { class: 'wm-bank' });
  const pinned = h('div', { class: 'wm-pinned' });
  const mixer = h('div', { class: 'wm' }, strips, pinned);
  const editor = h('div', { class: 'wm-edit', hidden: true });
  const desk = followDesk(ctx, deskId, () => render(), () => rebuild());
  const last = remembered(ctx, 'bank', desk);
  const vca = vcaEditor(ctx, { desk, onToggle: () => render() });
  container.append(h('div', { class: 'wg sc-view' }, desk.el, banner, mixer, editor, vca.el));

  // ── header: send target, banks, layers, scenes ──
  let bankButtons = [];
  const targetSelect = ctx.header.addSelect({
    title: t('mixer.target.title'),
    options: [{ value: '', label: t('mixer.main') }],
    value: '',
    onChange: (value) => show(bank, parseStrip(value)),
  });
  const spacer = ctx.header.addSpacer();
  const layerMenu = ctx.header.addMenu({
    icon: 'faders',
    title: t('layer.menu'),
    items: () => [
      { label: t('layer.new'), icon: 'plus', onClick: () => setTimeout(newLayer) },
      { label: t('vca.menu'), icon: 'link', disabled: !vcaBank(), onClick: () => (last.set(VCA), show(vcaBank(), null)) },
      ...(bank?.layer
        ? [
            { label: t('layer.edit'), icon: 'edit', onClick: () => edit(true) },
            ...(isMonitor(bank) ? [{ label: t('share.open'), icon: 'headphones', onClick: () => setTimeout(() => shareMix(ctx, layerMenu.el, bank)) }] : []),
            { label: t('layer.delete', { name: bank.label }), icon: 'trash', confirm: true, onClick: () => deleteLayer(ctx, bank) },
          ]
        : []),
    ],
  });
  sceneMenu(ctx, desk);

  const vcaBank = () => banks.find((b) => b.id === VCA);
  const exists = ([kind, n]) => hasStrip(desk.about, kind, n);
  /** What a fader can be the send to: whatever some strip has a level towards. */
  const targets = () => {
    const kinds = new Set(Object.values(desk.about?.strips ?? {}).flatMap((k) => Object.entries(k.sends ?? {}).filter(([, leaves]) => leaves.includes('level')).map(([to]) => to)));
    return stripsOf(desk.about).filter(([kind]) => kinds.has(kind));
  };

  const writer = createWriter(ctx, desk, (param) => byParam.get(param)?.forEach((v) => v.update()));
  const view = { ctx, desk, writer, onVca: (n) => vca.open(n) };
  /** The strip as it is shown already, if it is the same one: a fader somebody holds stays held while others come and go. */
  const stripFor = (kind, n, to = null) => {
    const id = `${abilityOf(desk.about, kind, n)} ${to && abilityOf(desk.about, ...to)}`;
    return views.find((v) => v.id === id) ?? { ...createStrip(view, kind, n, to), id };
  };
  /** Shows `els` in this order. One that stays is never taken out and put in again, which would let go of it. */
  const place = (parent, els) => {
    for (const el of [...parent.children]) if (!els.includes(el)) el.remove();
    els.forEach((el, i) => {
      const next = parent.children[i] ?? null;
      if (next !== el) el.parentNode === parent && parent.moveBefore ? parent.moveBefore(el, next) : parent.insertBefore(el, next);
    });
  };

  /** The banks of the desk and its layers; the shown one is kept if it is still there. */
  function rebuild() {
    if (!desk.about || !layers) return;
    banks = [...layers, ...deskBanks(desk.about)];
    for (const b of bankButtons) b.remove();
    bankButtons = banks.map((b) => {
      const button = ctx.header.addButton({ label: b.label, title: t('mixer.bank', { bank: b.label }), onClick: () => choose(b) });
      spacer.before(button.el);
      return button;
    });
    targetSelect.setOptions([{ value: '', label: t('mixer.main') }, ...targets().map((to) => ({ value: to.join('/'), label: stripLabel(...to) }))]);
    // The one the operator chose; else the one on show, since a layer somebody adds must not change the faders under a hand.
    const next = banks.find((b) => b.id === last.get()) ?? banks.find((b) => b.id === bank?.id) ?? banks[0];
    if (!next.layer) editing = false;
    show(next, bank && bank.to?.join() === next.to?.join() ? target : (next.to ?? null));
  }

  /** The operator's choice, kept over a reload. A bank keeps the send target, unless a layer brings its own. */
  function choose(next) {
    last.set(next.id);
    show(next, next.to ?? (bank?.to ? null : target));
  }

  function show(nextBank, nextTarget) {
    if (!nextBank) return;
    if (nextBank.id !== bank?.id || nextTarget?.join() !== target?.join()) for (const v of views) v.fader.release();
    if (nextBank.id !== bank?.id) {
      editing = false;
      vca.close();
    }
    bank = nextBank;
    target = nextTarget && exists(nextTarget) ? nextTarget : null;
    banks.forEach((b, i) => bankButtons[i].setActive(b.id === bank.id));
    targetSelect.value = target ? target.join('/') : '';
    // The main fader stays in reach, and with a send target that target's own level.
    const master = target ?? ['main', 1];
    const shown = bank.strips.filter(exists);
    const inBank = shown.map(([kind, n]) => stripFor(kind, n, target));
    const own = shown.some((s) => !target && s.join() === master.join()) || !exists(master) ? [] : [stripFor(...master)];
    views = [...inBank, ...own];
    byParam.clear();
    for (const v of views) for (const param of v.keys) byParam.set(param, [...(byParam.get(param) ?? []), v]);
    place(strips, inBank.length ? inBank.map((v) => v.el) : [Empty(t('layer.empty'))]);
    place(pinned, own.map((v) => v.el));
    pinned.hidden = !own.length;
    if (editing) drawEditor();
    render();
  }

  function render() {
    const busy = editing || vca.shown;
    editor.hidden = !editing;
    vca.el.hidden = !vca.shown;
    mixer.hidden = busy;
    banner.hidden = !target || busy;
    mixer.classList.toggle('sending', !!target);
    if (target) {
      banner.textContent = t('mixer.sending', { target: stripName(desk, ...target) });
      for (const el of [banner, mixer]) el.style.setProperty('--wm-to', stripColor(desk, ...target));
    }
    for (const v of views) v.update();
  }

  // ── layers ──

  let saving = 0; // changes of the edited layer on their way: until they are back, what is shown here is the newer one
  /** Changes the layer being edited. A press right after another builds on it, not on what is stored so far. */
  async function change(what) {
    bank = { ...bank, ...what };
    if ('to' in what) target = bank.to;
    drawEditor();
    saving++;
    const stored = await storeLayer(ctx, bank);
    saving--;
    if (!stored && !saving) rebuild(); // it said why; what is shown is what is stored
  }
  const edit = (on) => {
    editing = on;
    if (on) drawEditor();
    render();
  };
  async function newLayer() {
    const name = await ctx.ui.promptPopover(bankButtons.at(-1)?.el ?? container, { label: t('layer.name'), okLabel: t('layer.create') });
    if (!name?.trim()) return;
    const layer = { desk: desk.id, id: crypto.randomUUID().slice(0, 8), layer: true, label: name.trim(), order: (layers.at(-1)?.order ?? 0) + 1, strips: [], to: null };
    last.set(layer.id); // shown once it is stored
    bank = layer;
    editing = true;
    storeLayer(ctx, layer);
  }

  /** Every strip of the desk as a button: a press adds it at the end, another takes it out. */
  function drawEditor() {
    const focused = document.activeElement?.dataset?.pick;
    const choice = Select({ options: [{ value: '', label: t('mixer.main') }, ...targets().map((to) => ({ value: to.join('/'), label: stripName(desk, ...to) }))], title: t('mixer.target.title') });
    choice.value = bank.to?.join('/') ?? '';
    choice.addEventListener('change', () => change({ to: parseStrip(choice.value) }));
    const chosen = bank.strips.map((s) => s.join('/'));
    const usable = ([kind, n]) => kind !== 'mgrp' && (!bank.to || sendOf(desk.about, kind, n, ...bank.to));
    editor.replaceChildren(
      h('header', {}, h('b', {}, bank.label), t('layer.sets'), choice, h('span', { class: 'sc-grow' }), Btn({ label: t('layer.done'), icon: 'check', onClick: () => edit(false) })),
      h('div', { class: 'sc-hint' }, t('layer.hint')),
      h(
        'div',
        { class: 'wm-picks' },
        ...stripsOf(desk.about)
          .filter(usable)
          .map((s) => {
            const id = s.join('/');
            const at = chosen.indexOf(id);
            return pickButton(ctx, desk, s, { on: at >= 0, mark: at + 1, onPress: () => change({ strips: at < 0 ? [...bank.strips, s] : bank.strips.filter((o) => o.join('/') !== id) }) });
          }),
      ),
    );
    if (focused) editor.querySelector(`[data-pick="${focused}"]`)?.focus();
  }

  followLayers(ctx, (list) => {
    layers = list.map((layer) => (saving && layer.id === bank.id ? bank : layer));
    rebuild();
  }, desk.id);

  // ── what the desk reports: only the strips a parameter belongs to are drawn again, once a frame ──
  const dirty = new Set();
  const draw = rafThrottle(() => {
    for (const v of dirty) v.update();
    dirty.clear();
    vca.update();
  });
  desk.watch('**', (param) => {
    const hit = byParam.get(param);
    if (!hit && !vca.shown) return;
    for (const v of hit ?? []) dirty.add(v);
    draw();
  });
  ctx.selection.on(() => views.forEach((v) => v.update()));
  watchMeters(ctx, desk, (levelsOf) => {
    for (const v of views) v.fader.meter(desk.online ? levelsOf(v.kind, v.n) : null);
  });
  render();
}
