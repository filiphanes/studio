/**
 * The `dmxValues` form widget: the values of a cue as a sheet, a row per fixture and a column per channel
 * type, with the form's bars as cells. An empty cell is not recorded: entering a value records it, Delete takes it out.
 *
 *  - A fixture with subfixtures is one row (×18) that shows the range of their values and sets those that are recorded
 *    (all of them when none is); ×18 opens a row per subfixture.
 *  - A fixture's name and a channel's name are menus: change it to another one, or remove it.
 *  - ＋ Fixture records a fixture (with the values the others have), ＋ Channel a channel type (at its default) on every
 *    fixture of the sheet that has it.
 *  - The context menu of a cell takes its value out; it also releases the attribute (value −1).
 */
import { paramSlider } from '@studio/schema-form';
import { editLevel, formatLevel, levelField } from '../lib/levels.js';
import { channelsOf, list } from '../lib/model.js';
import { label } from '../lib/ui.js';
import { addChannel, addFixture, replaceChannel, replaceFixture, setValues, sheetOf, slotKey, valueIndex } from '../lib/values.js';

const RELEASED = '↩';
const LEVEL = 'percent';
const CSS = `
.dmx-vals-adds { display:flex; gap:1px; }
.dmx-vals { container-type:inline-size; overflow-x:auto; }
.dmx-vals-row { --name:clamp(88px, 33cqw, 180px); display:grid; grid-template-columns:var(--name) repeat(var(--n), minmax(44px, 1fr)); gap:1px; min-width:calc(var(--name) + var(--n) * 45px); margin-bottom:1px; }
.dmx-vals-row:last-child { margin-bottom:0; }
.dmx-vals-h > :first-child { position:sticky; left:0; z-index:1; background:var(--bg); }
.dmx-vals-btn { all:unset; box-sizing:border-box; display:flex; align-items:center; gap:3px; min-width:0; min-height:var(--cell-h, 24px); padding:0 6px; color:var(--text); font-size:12px; cursor:pointer; }
.dmx-vals-btn:is(:hover, [aria-expanded="true"]) { background:var(--header-2); }
.dmx-vals-btn:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.dmx-vals-btn:disabled { cursor:default; background:none; }
.dmx-vals-btn > * { flex:none; }
.dmx-vals-btn > b { flex:0 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; }
.dmx-vals-btn small { font:600 10px var(--mono); }
.dmx-vals-btn :is(.sc-ico, small) { color:var(--text-faint); }
.dmx-vals-h .dmx-vals-btn { justify-content:center; min-height:20px; padding:0 2px; color:var(--text-faint); font-size:11px; }
.dmx-vals-h .dmx-vals-btn > b { font-weight:500; }
.dmx-vals-name { position:sticky; left:0; z-index:1; display:flex; align-items:stretch; min-width:0; background:var(--panel-2); }
.dmx-vals-name > .dmx-vals-btn:first-child { flex:1; }
.dmx-vals-name.sub { align-items:center; justify-content:flex-end; padding:0 6px; color:var(--text-dim); font-size:12px; }
.dmx-vals-open { padding:0 4px; }
.dmx-vals-open[aria-expanded="true"] .sc-ico { transform:rotate(90deg); }
.dmx-vals .sf-slider-val { padding:0 2px; }
.dmx-vals .sf-slider:is(.empty, .part) .sf-slider-val { color:var(--text-faint); }
`;

export function valuesWidget(ctx, model) {
  const { h, Btn, contextMenu, iconEl, injectCss, openMenu } = ctx.ui;
  const t = ctx.t;
  injectCss('dmx-values', CSS);
  const channelName = (ct) => model.rec['channel-type'].get(ct)?.name ?? `#${ct}`;
  const fixtureName = (id) => label(model, 'fixture', id);

  return ({ value, emit, readOnly }) => {
    let values = [];
    let index = new Map();
    let built = ''; // the structure the table was built for
    let cells = []; // { fixture, paint() }
    const shown = { fixtures: new Set(), channels: new Set() }; // emptied by hand: they stay in the sheet
    const open = new Set(); // fixtures with a row per subfixture
    const table = h('div', { class: 'dmx-vals', role: 'group', 'aria-label': t('schemas.values') });
    const addBtn = (label, title, onClick) => Btn({ icon: 'plus', label, title, size: 'xs', class: 'sf-add', onClick });
    const add = readOnly ? null : h('span', { class: 'dmx-vals-adds' }, addBtn(t('kinds.fixture'), t('values.addFixture'), addFixtureMenu), addBtn(t('values.channel'), t('values.addChannel'), addChannelMenu));

    // ── changes ──
    /** Write the list; `fixture` limits the repaint to its cells. */
    const change = (next, fixture = null) => {
      values = next;
      emit(next);
      render(fixture);
    };
    /** Take values out of the list. A cell emptied by hand leaves its row and column where they are. */
    const takeOut = (id, subs, ct) => {
      shown.fixtures.add(id);
      shown.channels.add(ct);
      change(values.filter((v) => !(v.fixtureId === id && v.channelType === ct && subs.includes(v.subId ?? 0))), id);
    };
    const removeFixture = (id) => {
      shown.fixtures.delete(id);
      change(values.filter((v) => v.fixtureId !== id));
    };
    const removeChannel = (ct) => {
      shown.channels.delete(ct);
      change(values.filter((v) => v.channelType !== ct));
    };

    // ── cells ──
    /** One bar for the slots of a fixture and a channel type: a subfixture's, or all of them. */
    function cell(row, ct, subs, name) {
      const recorded = () => subs.filter((s) => index.has(slotKey(row.id, s, ct)));
      const set = (v) => {
        const some = recorded();
        change(setValues(values, (some.length ? some : subs).map((subId) => ({ fixtureId: row.id, subId, channelType: ct, value: v }))), row.id);
      };
      const fine = channelsOf(model, row.id).some((c) => c.channelType === ct && c.res === '16bit');
      const field = levelField(LEVEL, { fine });
      let range = null; // [lowest, highest] while the subfixtures differ
      const bar = paramSlider({
        ...field,
        label: `${name}, ${channelName(ct)}`,
        confirm: true, // entering the highest value of a range sets them all to it
        formatValue: (v) => (range && v === range[1] ? range.map((x) => (x < 0 ? RELEASED : Math.round(x * 100))).join('–') : v < 0 ? RELEASED : formatLevel(v, LEVEL, { fine, exact: true })),
        editValue: (v) => (range || v < 0 ? '' : editLevel(v, LEVEL, { fine })),
        onChange: set,
      });
      bar.input.disabled = readOnly;
      bar.el.dataset.ct = ct;
      bar.el.addEventListener('keydown', (e) => {
        if (e.target === bar.el && !readOnly && (e.key === 'Delete' || e.key === 'Backspace') && recorded().length) takeOut(row.id, subs, ct);
      });
      const paint = () => {
        const some = recorded();
        const all = some.map((s) => index.get(slotKey(row.id, s, ct)));
        const [lo, hi] = [Math.min(...all), Math.max(...all)];
        range = lo < hi ? [lo, hi] : null;
        bar.set(all.length ? hi : null);
        const part = all.length > 0 && all.length < subs.length;
        bar.el.classList.toggle('empty', !all.length);
        bar.el.classList.toggle('part', part);
        bar.el.title = [`${name} · ${channelName(ct)}`, part && t('values.part', { n: all.length, total: subs.length }), hi < 0 && all.length && t('values.released')].filter(Boolean).join('\n');
      };
      cells.push({ fixture: row.id, paint });
      return { el: bar.el, recorded, set, takeOut: () => takeOut(row.id, subs, ct) };
    }

    // ── names ──
    /** A fixture's or a channel's name: a button with a menu that changes or removes it. */
    const nameButton = (name, items) =>
      h('button', { type: 'button', class: 'dmx-vals-btn', title: readOnly ? name : `${name}\n${t('values.menu')}`, 'aria-haspopup': 'menu', disabled: readOnly, onclick: (e) => openList(e, items()) }, h('b', {}, name), readOnly ? null : iconEl('chevronDown', { size: 9 }));
    const openList = (e, items) => openMenu(e.currentTarget, items, { fromKeyboard: e.detail === 0, search: items.length > 12 });
    const focus = (at) => table.querySelector(at)?.focus();
    const listed = () => sheetOf(model, values, shown);
    /** Menu items of the fixtures: those that can come in, then the others, greyed and with the reason. */
    const fixtureItems = (sheet, onPick, except = null) => {
      const has = new Set(sheet.rows.map((r) => r.id));
      const why = (id) => (has.has(id) ? t('values.here') : channelsOf(model, id).length ? null : t('values.noChannels'));
      const items = list(model, 'fixture').filter((f) => f.id !== except).map(({ id }) => ({ label: fixtureName(id), hint: why(id), disabled: !!why(id), onClick: () => onPick(id) }));
      return [...items.filter((i) => !i.disabled), ...items.filter((i) => i.disabled)];
    };
    const otherChannels = (sheet) => [...new Set(sheet.rows.flatMap((r) => channelsOf(model, r.id).map((c) => c.channelType)))].filter((ct) => !sheet.columns.includes(ct));
    const menuOf = (remove, others) => [{ icon: 'trash', ...remove }, ...(others.length ? ['-', { group: t('values.change') }, ...others] : [])];
    const fixtureMenu = (id) =>
      menuOf(
        { label: t('values.remove', { name: fixtureName(id) }), onClick: () => removeFixture(id) },
        fixtureItems(listed(), (to) => {
          shown.fixtures.delete(id);
          change(replaceFixture(model, values, id, to));
          focus(`[data-fixture="${to}"] .dmx-vals-btn`);
        }, id),
      );
    const channelMenu = (ct) =>
      menuOf(
        { label: t('values.remove', { name: channelName(ct) }), onClick: () => removeChannel(ct) },
        otherChannels(listed()).map((to) => ({
          label: channelName(to),
          onClick: () => {
            shown.channels.delete(ct);
            change(replaceChannel(model, values, ct, to, listed().rows.map((r) => r.id)));
            focus(`.sf-slider[data-ct="${to}"]`);
          },
        })),
      );

    /** One line of the sheet: a fixture, or one of its subfixtures (`sub`). */
    function line(sheet, row, sub = null) {
      const many = sub == null && row.subs.length > 1;
      const name = sub == null ? fixtureName(row.id) : `${fixtureName(row.id)}, ${t('schemas.subId')} ${sub}`;
      const own = new Map();
      for (const ct of sheet.columns) {
        const subs = (row.slots.get(ct) ?? []).filter((s) => sub == null || s === sub);
        if (subs.length) own.set(ct, cell(row, ct, subs, name));
      }
      const head =
        sub != null
          ? h('div', { class: 'dmx-vals-name sub', title: name }, String(sub))
          : h(
              'div',
              { class: 'dmx-vals-name' },
              nameButton(name, () => fixtureMenu(row.id)),
              many ? h('button', { type: 'button', class: 'dmx-vals-btn dmx-vals-open', title: t('values.subfixtures'), 'aria-label': t('values.subfixtures'), 'aria-expanded': String(open.has(row.id)), onclick: () => toggle(row.id) }, h('small', {}, `×${row.subs.length}`), iconEl('chevronRight', { size: 10 })) : null,
            );
      const el = h('div', { class: 'dmx-vals-row', 'data-fixture': String(row.id), ...(sub == null ? {} : { 'data-sub': String(sub) }) }, head, sheet.columns.map((ct) => own.get(ct)?.el ?? h('span')));
      if (!readOnly)
        contextMenu(el, (e) => {
          const ct = Number(e.target.closest?.('[data-ct]')?.dataset.ct);
          const at = own.get(ct);
          return [
            at && { icon: 'stop', label: t('values.release', { name: channelName(ct) }), onClick: () => at.set(-1) },
            at?.recorded().length && { icon: 'close', label: t('values.remove', { name: channelName(ct) }), onClick: at.takeOut },
            fixtureMenu(row.id)[0],
          ].filter(Boolean);
        });
      return el;
    }

    function toggle(id) {
      if (!open.delete(id)) open.add(id);
      render();
      table.querySelector(`[data-fixture="${id}"] .dmx-vals-open`)?.focus();
    }

    // ── the sheet ──
    function render(fixture = null) {
      index = valueIndex(values);
      const sheet = sheetOf(model, values, shown);
      const structure = JSON.stringify([sheet.columns, sheet.rows.map((r) => [r.id, open.has(r.id), [...r.slots]])]);
      if (structure !== built) {
        built = structure;
        fixture = null;
        cells = [];
        const heads = sheet.columns.map((ct) => {
          const el = nameButton(channelName(ct), () => channelMenu(ct));
          if (!readOnly) contextMenu(el, () => channelMenu(ct));
          return el;
        });
        table.style.setProperty('--n', String(sheet.columns.length));
        table.replaceChildren(
          ...(sheet.rows.length ? [h('div', { class: 'dmx-vals-row dmx-vals-h' }, h('span'), heads)] : []),
          ...sheet.rows.flatMap((row) => [line(sheet, row), ...(open.has(row.id) && row.subs.length > 1 ? row.subs.map((s) => line(sheet, row, s)) : [])]),
        );
      }
      for (const c of cells) if (fixture == null || c.fixture === fixture) c.paint();
    }

    // ── add ──
    function addFixtureMenu(e) {
      if (!list(model, 'fixture').length) return ctx.toast(t('inspect.needRecord', { kind: t('kinds.fixture') }), 'warn');
      openList(e, fixtureItems(listed(), (id) => (change(addFixture(model, values, id)), focus(`[data-fixture="${id}"] .sf-slider`))));
    }
    function addChannelMenu(e) {
      const sheet = listed();
      const items = otherChannels(sheet).map((ct) => ({ label: channelName(ct), onClick: () => (change(addChannel(model, values, ct, sheet.rows.map((r) => r.id))), focus(`.sf-slider[data-ct="${ct}"]`)) }));
      openList(e, items.length ? items : [{ label: t(sheet.rows.length ? 'values.allChannels' : 'values.fixtureFirst'), disabled: true }]);
    }

    const set = (v) => {
      values = Array.isArray(v) ? v : [];
      render();
    };
    set(value);
    return { el: table, set, addButton: add };
  };
}
