/**
 * The copy view of the Channel and Effects panels: settings of this strip or effect, or of a preset, put on other strips. What is copied is chosen in
 * parts (parts.js), where to is chosen strip by strip, and one hold does it. Everything goes through the desk's `@apply`, which
 * answers with what the strips held before, and Undo sends just that.
 */
import { MAKES, RACK, stripLabel, stripsOf } from './model.js';
import { PARTS, PRESETS, SOUND, partOf, pick } from './parts.js';
import { pickButton, stripName, stripTitle } from './ui.js';

export const COPY_CSS = `
.wy { flex:1; min-width:0; display:flex; flex-direction:column; background:var(--panel); }
.wy-body { flex:1; min-height:0; overflow:auto; padding:0 6px 8px; }
.wy-row { display:flex; flex-wrap:wrap; align-items:center; gap:4px; padding:6px 0; }
.wy-row > b { min-width:44px; }
.wy-row select { height:32px; max-width:100%; }
.wy-row .sc-btn { height:32px; }
.wy-row .sc-btn.on { background:var(--accent-fill); }
.wy-foot { flex:none; display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:6px; border-top:1px solid var(--border); }
.wy-foot .sc-btn { min-height:40px; }
.wy-foot [role=status] { flex:1 1 200px; font-size:12px; }
`;

const APPLY_TIMEOUT_MS = 20_000;

/**
 * `source()` → { strip: [kind, n], leaves: [[leaf, value]] | null } of the strip shown (null while it is being read); `nameOf(leaf)` →
 * its name; `desk()` the followed desk (ui.js); `targets(about)` → what they can be put on, `parts` what is copied here, `many` the text for
 * a number of them. → { el, open, toggle(), update() }; `onToggle` runs when it opens or closes.
 */
const STRIPS = (about) => stripsOf(about, (k) => k.detail);
const OF_STRIPS = Object.keys(PARTS).filter((part) => !['effect', 'patch'].includes(part));
export function copyView(ctx, { desk, source, nameOf, onToggle, targets: targetsOf = STRIPS, parts: allowed = OF_STRIPS, many = 'copy.strips' }) {
  const { h, Btn, Select, confirmable } = ctx.ui;
  const { t } = ctx;
  let open = false;
  let presets = new Map(); // id → record
  let from = ''; // a preset's id, or '' for the strip shown
  let what = new Set(SOUND);
  const to = new Set(); // 'ch/2'
  let undo = null; // [{ strip, values }]
  let busy = false;
  let drawn = '';

  const fromSelect = Select({ options: [], title: t('copy.from') });
  fromSelect.addEventListener('change', () => {
    from = fromSelect.value;
    // A preset is mostly wanted on the strip in front of the engineer.
    if (from && !to.size && source()) to.add(source().strip.join('/'));
    status.textContent = '';
    update();
  });
  const save = Btn({ label: t('copy.save'), icon: 'plus', onClick: () => savePreset() });
  const remove = confirmable(Btn({ label: t('copy.delete'), icon: 'trash' }), { onConfirm: () => ctx.kv.delete(PRESETS + from) });
  const note = h('div', { class: 'sc-hint' });
  const parts = h('div', { class: 'wy-row' });
  const picks = h('div', { class: 'wm-picks' });
  const run = confirmable(h('button', { type: 'button', class: 'sc-btn sc-btn-primary', 'data-copy': '' }), { onConfirm: () => copy() });
  const back = confirmable(h('button', { type: 'button', class: 'sc-btn', 'data-undo': '' }), { onConfirm: () => undoLast() });
  const status = h('span', { role: 'status' });
  const el = h(
    'div',
    { class: 'wy', hidden: true },
    h('div', { class: 'wy-body' }, h('div', { class: 'wy-row' }, h('b', {}, t('copy.from')), fromSelect, save, remove, h('span', { class: 'sc-grow' }), Btn({ label: t('layer.done'), icon: 'check', onClick: () => toggle(false) })), note, parts, h('div', { class: 'wy-row' }, h('b', {}, t('copy.to'))), picks),
    h('div', { class: 'wy-foot' }, run, back, status),
  );

  const entries = () => (from ? Object.entries(presets.get(from)?.values ?? {}) : (source()?.leaves ?? []));
  const present = () => {
    const there = new Set(entries().map(([leaf]) => partOf(leaf)));
    return allowed.filter((part) => there.has(part));
  };
  const chosen = () => present().filter((part) => what.has(part));
  const targets = () => {
    const self = from ? null : source()?.strip.join('/');
    return targetsOf(desk().about).filter((s) => s.join('/') !== self);
  };
  const names = (list) => (list.length > 4 ? t(many, { count: list.length }) : list.map((s) => (s[0] === RACK ? stripLabel(...s) : stripTitle(desk(), ...s))).join(', '));

  async function send(jobs) {
    busy = true;
    update();
    const done = { strips: [], refused: new Set(), before: [], error: null };
    for (const { strip, values } of jobs) {
      try {
        const { refused, before } = await ctx.bus.request(desk().key('@apply'), { strip, values }, { timeout: APPLY_TIMEOUT_MS });
        done.strips.push(strip.split('/'));
        done.before.push({ strip, values: before });
        for (const leaf of refused) done.refused.add(leaf);
      } catch (err) {
        done.error = err;
        break; // the desk went away, and so would the next
      }
    }
    busy = false;
    return done;
  }
  const told = ({ strips, refused, error }, key) => {
    const left = [...refused].map(nameOf);
    const text = [
      strips.length ? t(key, { strips: names(strips) }) : null,
      left.length ? t('copy.refused', { list: left.slice(0, 5).join(', ') + (left.length > 5 ? ` +${left.length - 5}` : '') }) : null,
      error ? t('copy.failed', { error: error.message }) : null,
    ];
    status.textContent = text.filter(Boolean).join(' ');
    update();
  };
  async function copy() {
    const values = pick(entries(), chosen());
    const jobs = targets().map((s) => s.join('/')).filter((id) => to.has(id)).map((strip) => ({ strip, values }));
    if (busy || !jobs.length || !Object.keys(values).length) return;
    const done = await send(jobs);
    undo = done.before.length ? done.before : undo;
    told(done, 'copy.done');
  }
  async function undoLast() {
    if (busy || !undo) return;
    const done = await send(undo);
    undo = undo.slice(done.strips.length); // what a lost desk left undone can still be undone
    if (!undo.length) undo = null;
    told(done, 'copy.undone');
  }

  async function savePreset() {
    const values = pick(entries(), chosen());
    const name = (await ctx.ui.promptPopover(save, { label: t('copy.save.name'), value: stripTitle(desk(), ...source().strip), okLabel: t('copy.save.ok') }))?.trim().slice(0, 40);
    if (!name) return;
    if ([...presets.values()].some((p) => p.name === name)) return void ctx.toast(t('copy.save.taken', { name }), 'warn');
    if (await ctx.kv.write(PRESETS + crypto.randomUUID().slice(0, 8), { name, desk: desk().about.type, values })) status.textContent = t('copy.saved', { name });
  }

  function toggle(on = !open) {
    open = on;
    el.hidden = !open;
    onToggle(open);
    update();
  }

  function update() {
    if (!open || !source()) return;
    if (from && !presets.has(from)) from = '';
    const list = targets();
    const some = list.filter((s) => to.has(s.join('/')));
    const ready = desk().usable && !busy && chosen().length > 0;
    run.disabled = !ready || !some.length;
    run.textContent = !chosen().length ? t('copy.nothing') : some.length ? t('copy.run', { strips: names(some) }) : t('copy.none');
    back.hidden = !undo;
    if (undo) back.textContent = t('copy.undo', { strips: names(undo.map(({ strip }) => strip.split('/'))) });
    back.disabled = !desk().usable || busy;
    save.hidden = !!from;
    save.disabled = !chosen().length;
    remove.hidden = !from;
    const make = presets.get(from)?.desk;
    note.textContent = make && make !== desk().about?.type ? t('copy.otherDesk', { desk: MAKES[make] ?? make }) : '';

    const now = JSON.stringify([from, source().strip, present(), [...what], [...to], [...presets].map(([id, p]) => [id, p.name]), [source().strip, ...list].map((s) => stripTitle(desk(), ...s))]);
    if (now === drawn) return;
    drawn = now;
    const focused = document.activeElement?.dataset ?? {};
    fromSelect.replaceChildren(
      h('option', { value: '' }, stripName(desk(), ...source().strip)),
      presets.size ? h('optgroup', { label: t('copy.presets') }, ...[...presets].sort(([, a], [, b]) => a.name.localeCompare(b.name)).map(([id, p]) => h('option', { value: id }, p.name))) : null,
    );
    fromSelect.value = from;
    parts.hidden = allowed.length < 2; // nothing to choose
    parts.replaceChildren(
      h('b', {}, t('copy.what')),
      ...present().map((part) => {
        const on = what.has(part);
        const btn = h('button', { type: 'button', class: `sc-btn${on ? ' on' : ''}`, 'data-part': part, 'aria-pressed': String(on) }, t(`part.${part}`));
        btn.addEventListener('click', () => {
          what = new Set(on ? [...what].filter((p) => p !== part) : [...what, part]);
          update();
        });
        return btn;
      }),
    );
    picks.replaceChildren(
      ...list.map((s) => {
        const id = s.join('/');
        return pickButton(ctx, desk(), s, {
          on: to.has(id),
          onPress: () => {
            if (!to.delete(id)) to.add(id);
            update();
          },
        });
      }),
    );
    const again = focused.pick ? `[data-pick="${focused.pick}"]` : focused.part ? `[data-part="${focused.part}"]` : null;
    if (again) el.querySelector(again)?.focus();
  }

  ctx.kv.watch(`${PRESETS}*`, () => {
    // An effect's presets are of no use to a channel, nor the other way round.
    const fits = ({ values }) => Object.keys(values ?? {}).some((leaf) => allowed.includes(partOf(leaf)));
    presets = new Map(ctx.kv.entries(`${PRESETS}*`).filter(({ value }) => fits(value)).map(({ key, value }) => [key.slice(PRESETS.length), value]));
    update();
  });
  return {
    el,
    get open() {
      return open;
    },
    toggle,
    update,
    /** Another desk: its strips are others, and what these held is no longer theirs. */
    reset() {
      to.clear();
      undo = null;
      status.textContent = '';
    },
  };
}
