/**
 * Form widgets for a list of levels, one bar each as in the Programmer: the values of a preset by channel type
 * (`dmxPreset`), in the order of the families, and the effects of a cue (`dmxCueEffects`). Add offers what is not in
 * the list yet, × takes one out.
 */
import { fieldRow, paramSlider } from '@studio/schema-form';
import { levelField } from '../lib/levels.js';
import { list } from '../lib/model.js';
import { label } from '../lib/ui.js';

/**
 * `spec`: { key, level } the fields of an item (what it names, its level), kind (of the records it names), name(id),
 * title, compare(a, b), start(id) (the level of a new one, a bar's default), fine(id), group(id) (a menu heading, or
 * null), addTitle, allText.
 */
function levelList(ctx, model, spec) {
  const { h, Btn, iconEl, openMenu } = ctx.ui;
  const t = ctx.t;
  return ({ id, value, emit, readOnly }) => {
    let items = [];
    let bars = new Map(); // what an item names → its bar
    const box = h('div', { role: 'group', 'aria-label': spec.title });
    const add = Btn({ icon: 'plus', label: t('schema.add'), size: 'xs', class: 'sf-add', title: spec.addTitle, onClick: (e) => addMenu(e) });
    add.hidden = readOnly;

    const change = (next) => {
      emit(next);
      set(next);
    };
    function row(ref) {
      const name = spec.name(ref);
      const bar = paramSlider({
        ...levelField('percent', { fine: spec.fine?.(ref) }),
        id: `${id}-${ref}`,
        defaultValue: spec.start(ref),
        onChange: (v) => change(items.map((x) => (x[spec.key] === ref ? { ...x, [spec.level]: v } : x))),
      });
      bar.input.disabled = readOnly;
      bars.set(ref, bar);
      const title = t('values.remove', { name });
      const remove = readOnly ? null : h('button', { type: 'button', class: 'sf-mini sf-del sc-btn sc-btn-xs', title, 'aria-label': title, onclick: () => change(items.filter((x) => x[spec.key] !== ref)) }, iconEl('close', { size: 10 }));
      return fieldRow('', {}, { el: bar.el, id: bar.input.id }, { t, label: name, actions: remove }).el;
    }
    function set(next) {
      items = Array.isArray(next) ? next : [];
      const at = new Map(items.map((x) => [x[spec.key], x[spec.level]]));
      const refs = [...at.keys()].sort(spec.compare);
      if (refs.length !== bars.size || refs.some((ref) => !bars.has(ref))) {
        bars = new Map();
        box.replaceChildren(...refs.map(row));
      }
      for (const [ref, bar] of bars) bar.set(at.get(ref));
    }
    function addMenu(e) {
      const all = list(model, spec.kind);
      if (!all.length) return ctx.toast(t('inspect.needRecord', { kind: t(`kinds.${spec.kind}`) }), 'warn');
      const free = all.map((r) => r.id).filter((ref) => !bars.has(ref)).sort(spec.compare);
      const menu = free.flatMap((ref, i) => {
        const group = spec.group?.(ref);
        const heading = !group || (i && spec.group(free[i - 1]) === group) ? [] : [{ group }];
        const onClick = () => {
          change([...items, { [spec.key]: ref, [spec.level]: spec.start(ref) }]);
          bars.get(ref).el.focus();
        };
        return [...heading, { label: spec.name(ref), onClick }];
      });
      openMenu(add, menu.length ? menu : [{ label: spec.allText, disabled: true }], { fromKeyboard: e.detail === 0, search: free.length > 12 });
    }
    set(value);
    return { el: box, set, addButton: add };
  };
}

export function presetWidget(ctx, model) {
  const t = ctx.t;
  const type = (ct) => model.rec['channel-type'].get(ct);
  return levelList(ctx, model, {
    key: 'channelType',
    level: 'value',
    kind: 'channel-type',
    title: t('schemas.values'),
    name: (ct) => type(ct)?.name ?? `#${ct}`,
    compare: (a, b) => (type(a)?.family ?? Infinity) - (type(b)?.family ?? Infinity) || a - b,
    start: (ct) => type(ct)?.defaultValue ?? 0,
    /** A channel type that some fixture type has in 16 bits steps finer. */
    fine: (ct) => list(model, 'fixture-type').some((f) => (f.channels ?? []).some((c) => c.channelType === ct && c.res === '16bit')),
    group: (ct) => model.rec.family.get(type(ct).family)?.name ?? t('programmer.other'),
    addTitle: t('values.addChannel'),
    allText: t('values.allChannels'),
  });
}

export function cueEffectsWidget(ctx, model) {
  const t = ctx.t;
  return levelList(ctx, model, {
    key: 'effect',
    level: 'level',
    kind: 'effect',
    title: t('schemas.effects'),
    name: (id) => (model.rec.effect.has(id) ? label(model, 'effect', id) : `#${id}`),
    compare: (a, b) => a - b,
    start: () => 1,
    addTitle: t('cues.addEffect'),
    allText: t('cues.allEffects'),
  });
}
