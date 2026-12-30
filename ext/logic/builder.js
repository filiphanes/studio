/**
 * The visual editor of one Logic rule (the Logic panel opens it under the rule's row): its sources, its conditions
 * and what it writes, each line with its live value. The preview is the backend's own evaluation (common.js
 * compileRule) over the values as they arrive, so what a line shows is what the rule writes.
 *
 *   const b = ruleBuilder(ctx, { get, edit });
 *     get()        the rule being edited
 *     edit(rule)   the operator changed it
 *   b.el, b.refresh() after the rule changed from outside, b.dispose()
 *
 * The lines are rebuilt when the rule's structure changes (a line added, a source renamed, another conversion) and
 * never while the operator types: text and numbers go straight into the rule.
 */
import { commandIdOf, commandKey, isCommandKey, keyKind } from '@studio/keyexpr';
import { parseLink, resolveLink } from '@studio/link';
import { commandTitle, contributions, extensionCommands, extensionTitle, onExtensionsChange } from '@studio/extensions';
import { recordForm, schemaEditor, segmented, suggestFrom } from '@studio/schema-form';
import { applyAtPath, deref, emptyValue, isReadOnly } from '@studio/schema-registry';
import { busSchemaFor, commandSchemaFor, onSchemasChange, schemaFor, schemaList, schemaT } from '@studio/schemas';
import { autocomplete, rafThrottle } from '@studio/ui-kit';
import { compileRule, conditionsOf, conversionOf, CONVERSIONS, isSourceName, isUnary, nameFor, OPERATORS, preview, renameSource, ruleProblems as problemsOf, sourceOf } from '@studio/rule';
import { heldKey, holdOf } from '@studio/playback';
import { FUNCTION_NAMES } from '@studio/formula';
import { learn } from './learn.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A value as typed: JSON where it is some (0, true, "3", {…}), else the text itself. */
const parseLiteral = (text) => {
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const literalText = (value) => (value === undefined ? '' : typeof value === 'string' && parseLiteral(value) === value ? value : JSON.stringify(value));

/** What an extension declares about an address: { p (its schema), root, t, extId }, or null. */
function declared(address) {
  const link = parseLink(address);
  if (!link) return null;
  const kind = keyKind(link.key);
  const hit = kind === 'command' ? commandSchemaFor(commandIdOf(link.key)) : kind === 'bus' ? busSchemaFor(link.key) : schemaFor(link.key);
  if (!hit) return null;
  let p = deref(hit.schema, hit.root);
  let readOnly = isReadOnly(p);
  for (const segment of link.path ? link.path.split('.') : []) {
    p = deref(p?.properties?.[segment], hit.root);
    if (!p) return null;
    readOnly ||= isReadOnly(p);
  }
  return { p, root: hit.root, t: schemaT(hit.extId), extId: hit.extId, readOnly };
}

const titleOf = (info) => {
  if (!info) return '';
  const title = info.p.titleKey ? info.t(info.p.titleKey) : null;
  return title && title !== info.p.titleKey ? title : (info.p.title ?? '');
};
/** What keeps a rule from running, as far as the running extensions say which of their values can be held. */
export const ruleProblems = (rule) =>
  problemsOf(rule, {
    canHold(key) {
      const hit = schemaFor(key);
      return !hit || !!holdOf(deref(hit.schema, hit.root));
    },
  });
const isCommand = (address) => !!parseLink(address) && isCommandKey(parseLink(address).key);
/** What a fixed value starts as: the empty form of what the address declares, else nothing. */
const firstArgument = (address) => {
  const info = declared(address);
  return info ? emptyValue(info.p, info.root) : null;
};
const typeOf = (p) => (Array.isArray(p?.type) ? p.type.find((x) => x !== 'null') : p?.type);

export function ruleBuilder(ctx, { get, edit }) {
  const t = (key, params) => ctx.t(key, params);
  const { div, span, input, select, option, button } = ctx.van.tags;
  const uid = `lg-${ctx.instanceId}`;
  const suggest = suggestFrom((endpoint, data) => ctx.bus.request(endpoint, data), { kv: ctx.kv, labels: { none: t('noMatches'), down: ctx.t('common.backendDown') } });
  const el = div({ class: 'lg-builder' });

  // ── live values of the sources ──────────────────────────────────────
  const live = new Map(); // key → value
  const watched = new Map(); // key → off
  const syncSources = () => {
    const keys = new Set(
      Object.values(get()?.in ?? {})
        .map((spec) => parseLink(sourceOf(spec).address)?.key)
        .filter((key) => key && keyKind(key) !== 'command'),
    );
    // What a target has without the rule (`under`): its value, or what is beneath the one it is held at.
    if (get()?.hold) for (const { to } of get().then) if (parseLink(to) && keyKind(parseLink(to).key) === 'kv') for (const key of [parseLink(to).key, heldKey(parseLink(to).key)]) keys.add(key);
    for (const [key, off] of watched) {
      if (keys.has(key)) continue;
      off();
      watched.delete(key);
      live.delete(key);
    }
    for (const key of keys) {
      if (watched.has(key)) continue;
      const take = (value) => {
        if (!watched.has(key)) return;
        live.set(key, value);
        paint();
      };
      if (keyKind(key) === 'kv') {
        watched.set(key, () => {});
        watched.set(key, ctx.kv.watch(key, (_, value) => take(value)));
      } else {
        watched.set(key, ctx.bus.subscribe(key, take));
        ctx.bus.request(key, null, { timeout: 1500 }).then((value) => live.has(key) || take(value), () => {}); // a stream may answer its last value
      }
    }
  };

  // ── the preview ─────────────────────────────────────────────────────
  // Only the finished lines are compiled, so a half-built rule already shows what the rest gives.
  let compiled = null;
  let marks = []; // { field, el, only? }: what shows a problem
  let paints = []; // fns painting one line from the evaluation
  const compile = () => {
    const rule = get();
    const problems = ruleProblems(rule);
    const bad = new Set(problems.filter((p) => p.key !== 'problem.command').map((p) => p.field));
    const { any, list } = conditionsOf(rule);
    const conditions = list.map((_, i) => i).filter((i) => !bad.has(`when.${i}`));
    const lines = rule.then.map((_, i) => i).filter((i) => !bad.has(`then.${i}`));
    compiled = {
      plan: compileRule({ ...rule, when: { [any ? 'any' : 'all']: conditions.map((i) => list[i]) }, then: lines.map((i) => rule.then[i]) }),
      conditions,
      lines,
    };
    for (const mark of marks) {
      const problem = problems.find((p) => p.field === mark.field);
      // An empty field is unfinished, not wrong: only what was typed is marked.
      const show = !!problem && mark.filled();
      mark.el.classList.toggle('bad', show);
      mark.el.title = show ? t(problem.key, problem.params) : (mark.title ?? '');
    }
  };
  const paint = rafThrottle(() => {
    if (!compiled || !el.isConnected) return;
    const { plan, conditions, lines } = compiled;
    const values = plan.read((key) => live.get(key));
    const checks = plan.checks(values);
    const results = plan.results(values, (to) => [live.get(heldKey(to))?.under ?? live.get(to), 0]);
    const seen = {
      source: (name) => values[plan.sources.findIndex((s) => s.name === name)],
      met: plan.met(values),
      check: (i) => checks[conditions.indexOf(i)],
      result: (i) => ({ done: lines.includes(i), value: results[lines.indexOf(i)] }),
    };
    for (const fn of paints) fn(seen);
  });

  // Leaving a field by pressing a button commits the field first: the lines are rebuilt after the click, or the button
  // would be gone under the pointer.
  let pressing = false;
  let late = null; // the rebuild that waits: { focus }
  const released = () =>
    setTimeout(() => {
      pressing = false;
      const wait = late;
      late = null;
      if (wait && el.isConnected) render(wait.focus);
    }, 0);
  const pressed = () => (pressing = true);
  window.addEventListener('pointerdown', pressed, true);
  el.addEventListener('keydown', () => pressing && released(), true);
  let changing = null; // the field committing now: it has lost the focus by then
  el.addEventListener(
    'change',
    (e) => {
      changing = e.target;
      setTimeout(() => (changing = null), 0);
      if (pressing && changing.matches('select')) released(); // a native menu keeps the pointer
    },
    true,
  );
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, released, true);

  // ── edits ───────────────────────────────────────────────────────────
  /** Put the next version of the rule; `rebuild` when its lines are others now. */
  const put = (next, { rebuild = false, focus = null } = {}) => {
    edit(next);
    if (rebuild) return pressing ? void (late = { focus }) : render(focus);
    compile();
    syncSources();
    paint();
  };
  const putThen = (i, line, opts) => put({ ...get(), then: get().then.map((x, j) => (j === i ? line : x)) }, opts);
  const putConditions = (list, any, opts) => {
    const { when, ...rest } = get();
    put(list.length ? { ...rest, when: { [any ? 'any' : 'all']: list } } : rest, opts);
  };
  const putCondition = (i, c, opts) => {
    const { any, list } = conditionsOf(get());
    putConditions(list.map((x, j) => (j === i ? c : x)), any, opts);
  };

  // ── addresses ───────────────────────────────────────────────────────
  // Everything the studio holds, while the builder is open: the suggestions of the address fields.
  const domains = new Map();
  const watchDomains = () => {
    for (const id of new Set([...schemaList().map((e) => e.extId), 'timer', 'channel'])) if (!domains.has(id)) domains.set(id, ctx.kv.watch(`${id}/**`, () => {}));
  };
  /** Every concrete address, as autocomplete options. */
  const addresses = ({ target }) => {
    const out = new Map();
    const add = (address, value) => {
      const info = declared(address);
      if (out.has(address) || (target && info?.readOnly)) return;
      const title = titleOf(info);
      out.set(address, { value: address, label: title ? `${address} · ${title}` : address, title: address, hint: value === undefined ? extensionTitle(info?.extId ?? address.split('/')[0]) : preview(value) });
    };
    const addFields = (key, value, path = '', depth = 0) => {
      for (const [name, v] of Object.entries(value)) {
        if (/[.#\s]/.test(name) || !name) continue;
        const at = path ? `${path}.${name}` : name;
        if (isObject(v) && depth < 2) addFields(key, v, at, depth + 1);
        else if (!isObject(v)) add(`${key}#${at}`, v);
      }
    };
    for (const id of domains.keys()) {
      if (id === 'logic') continue;
      for (const { key, value } of ctx.kv.entries(`${id}/**`)) {
        if (isObject(value)) addFields(key, value);
        add(key, value);
      }
    }
    for (const e of schemaList()) {
      if (e.extId === 'logic' || e.kind === 'event' || e.kind === 'command') continue;
      // `<ext>/*/…` is one address for each of the extension's channels.
      const channel = e.pattern.split('/')[1] === '*' ? ctx.kv.entries(`channel/${e.extId}/*`).map(({ key }) => key.split('/')[2]) : [null];
      for (const id of channel) {
        const key = id ? e.pattern.replace('*', id) : e.pattern;
        if (key.includes('*')) continue;
        const p = deref(e.schema, e.root);
        if (e.kind === 'kv' || !target) for (const name of Object.keys(p?.properties ?? {})) add(`${key}#${name}`);
        add(key);
      }
    }
    if (target) for (const { id } of extensionCommands()) out.set(commandKey(id), { value: commandKey(id), icon: ctx.ui.iconEl('actions', { size: 11 }), label: `${commandTitle(id)} · ${commandKey(id)}`, title: commandKey(id), hint: t('command') });
    return [...out.values()];
  };
  const addressInput = ({ value, label, target = false, field, onAddress }) => {
    let last = value;
    const commit = (text) => {
      const address = text.trim();
      if (address === last) return;
      last = address;
      onAddress(address);
    };
    const node = input({ class: 'sc-input lg-address', value, spellcheck: false, autocomplete: 'off', placeholder: t(target ? 'targetPlaceholder' : 'sourcePlaceholder'), 'aria-label': label, 'data-role': 'address', onchange: (e) => commit(e.target.value) });
    let options = null;
    node.addEventListener('focus', () => (options = null), true);
    autocomplete(node, () => (options ??= addresses({ target })), { onPick: (it) => commit(it.value) });
    marks.push({ field, el: node, filled: () => !!node.value.trim() });
    return node;
  };

  // ── values ──────────────────────────────────────────────────────────
  /** A field for one value: by what its address declares, else as text. */
  const valueInput = ({ value, info, label, id, onValue, onEmpty = null }) => {
    const p = info?.p;
    const type = typeOf(p);
    if (type === 'boolean') {
      const node = select({ class: 'sc-select', 'aria-label': label, onchange: (e) => onValue(e.target.value === 'true') }, ...[true, false].map((v) => option({ value: String(v), selected: v === value }, t(v ? 'yes' : 'no'))));
      if (value === undefined) node.selectedIndex = -1;
      return node;
    }
    if (p && value !== undefined && (Array.isArray(p.enum) || type === 'string')) return schemaEditor(id, p, value, { onChange: (_, v) => onValue(v), idPrefix: uid, t: info.t, slider: false, segmentedEnums: false, suggest }).el;
    return input({
      class: 'sc-input',
      value: literalText(value),
      spellcheck: false,
      autocomplete: 'off',
      placeholder: label,
      'aria-label': label,
      oninput: (e) => {
        const next = parseLiteral(e.target.value);
        if (next === undefined && onEmpty) onEmpty();
        else onValue(next);
      },
    });
  };
  const numberInput = (value, label, onNumber, more = {}) =>
    input({ class: 'sc-input lg-num', type: 'number', step: 'any', value: Number.isFinite(value) ? value : '', 'aria-label': label, title: label, ...more, oninput: (e) => onNumber(e.target.value === '' ? undefined : Number(e.target.value)) });

  /** A comparison starts with something to compare with. */
  const firstValue = (address) => {
    const p = declared(address)?.p;
    if (typeOf(p) === 'boolean') return true;
    if (Array.isArray(p?.enum)) return p.enum[0];
    return undefined;
  };
  const rangeOf = (address) => {
    const p = declared(address)?.p;
    return [Number.isFinite(p?.minimum) ? p.minimum : 0, Number.isFinite(p?.maximum) ? p.maximum : 1];
  };

  // ── learning a source ───────────────────────────────────────────────
  let learning = null; // { name (of the source), stop }
  const learnButtons = new Map(); // source → its button's paint
  const paintLearn = () => {
    for (const fn of learnButtons.values()) fn();
  };
  const stopLearning = () => {
    learning?.stop();
    learning = null;
    paintLearn();
  };
  const startLearning = (name) => {
    stopLearning();
    const offers = contributions('logic.learn');
    const stop = learn(ctx.bus, offers, {
      onFound: (key, value) => {
        stopLearning();
        if (!(name in (get().in ?? {}))) return;
        setAddress(name, key);
        live.set(key, value); // what was just played, until the next message
        paint();
      },
      onNothing: () => {
        stopLearning();
        ctx.toast?.(t('learnNothing', { from: [...new Set(offers.map((o) => extensionTitle(o.extension)))].join(', ') }), 'warn');
      },
    });
    learning = { name, stop };
    paintLearn();
  };
  const learnBtn = (name) => {
    if (!contributions('logic.learn').length) return null;
    const text = span();
    const node = button({ class: 'sc-btn sc-btn-xs lg-learn', type: 'button', title: t('learnTitle'), onclick: () => (learning?.name === name ? stopLearning() : startLearning(name)) }, ctx.ui.iconEl('crosshair', { size: 11 }), text);
    learnButtons.set(name, () => {
      const on = learning?.name === name;
      text.textContent = on ? t('learning') : t('learn');
      node.setAttribute('aria-pressed', String(on));
    });
    learnButtons.get(name)();
    return node;
  };
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !learning) return;
    e.stopPropagation();
    stopLearning();
  });
  const offSuspend = ctx.onSuspend?.(stopLearning); // a hidden panel hears nothing

  // ── lines ───────────────────────────────────────────────────────────
  const names = () => Object.keys(get().in ?? {});
  const addressFor = (name) => sourceOf(get().in?.[name]).address;
  const removeBtn = (onClick) => ctx.ui.IconBtn({ class: 'lg-act', icon: 'close', title: t('removeRow'), onClick });
  const sourceSelect = (value, onName, field) => {
    const node = select(
      { class: 'sc-select lg-source', 'aria-label': t('source'), 'data-role': 'source', onchange: (e) => onName(e.target.value) },
      ...(names().includes(value) ? [] : [option({ value: '', selected: true, disabled: true }, t('pickSource'))]),
      ...names().map((name) => option({ value: name, selected: name === value }, name)),
    );
    marks.push({ field, el: node, filled: () => !!value });
    return node;
  };
  const formulaInput = ({ value, field, label, placeholder, onText }) => {
    const node = input({ class: 'sc-input lg-formula', value: value ?? '', spellcheck: false, autocomplete: 'off', placeholder, 'aria-label': label, 'data-role': 'formula', maxlength: '2000', oninput: (e) => onText(e.target.value) });
    marks.push({ field, el: node, filled: () => !!node.value.trim(), title: t('formulaTitle', { names: names().join(', '), functions: FUNCTION_NAMES.join(', ') }) });
    return node;
  };

  /** Another address for a source; a name nobody chose follows it. */
  const setAddress = (name, next) => {
    const { address, hasDefault, def } = sourceOf(get().in[name]);
    const others = names().filter((n) => n !== name);
    const automatic = name === nameFor(address, others);
    let rule = { ...get(), in: { ...get().in, [name]: hasDefault ? [next, def] : next } };
    if (automatic && next) rule = renameSource(rule, name, nameFor(next, others));
    put(rule, { rebuild: true });
  };

  const sourceRow = (name, i) => {
    const { address, hasDefault, def } = sourceOf(get().in[name]);
    const others = names().filter((n) => n !== name);
    const setSpec = (spec, opts) => put({ ...get(), in: Object.fromEntries(Object.entries(get().in).map(([k, v]) => [k, k === name ? spec : v])) }, opts);
    const nameInput = input({
      class: 'sc-input lg-name',
      value: name,
      spellcheck: false,
      autocomplete: 'off',
      'aria-label': t('sourceName'),
      title: t('sourceNameTitle'),
      'data-role': 'name',
      onchange: (e) => {
        const next = e.target.value.trim();
        if (next === name) return;
        if (isSourceName(next) && !others.includes(next)) return put(renameSource(get(), name, next), { rebuild: true });
        e.target.value = name;
        ctx.toast?.(t(others.includes(next) ? 'problem.duplicate' : 'problem.alias', { name: next }), 'warn');
      },
    });
    const value = span({ class: 'lg-live' });
    paints.push(({ source }) => {
      const v = resolveLink(live.get(parseLink(address)?.key), parseLink(address)?.path);
      value.textContent = preview(source(name));
      value.title = v === undefined && hasDefault ? t('fallbackUsed') : preview(source(name));
      value.classList.toggle('none', v === undefined);
    });
    return div(
      { class: 'lg-line lg-source-line' },
      nameInput,
      learnBtn(name), // before the address: Tab leaves that for the value to use while there is none
      addressInput({
        value: address,
        label: t('sourceAddress'),
        field: `in.${name}`,
        onAddress: (next) => {
          if (learning?.name === name) stopLearning(); // typed after all
          setAddress(name, next);
        },
      }),
      input({
        class: 'sc-input lg-fallback',
        value: hasDefault ? literalText(def) : '',
        spellcheck: false,
        autocomplete: 'off',
        placeholder: t('fallback'),
        title: t('fallbackTitle'),
        'aria-label': t('fallback'),
        'data-role': 'fallback',
        onchange: (e) => {
          const next = parseLiteral(e.target.value);
          setSpec(next === undefined ? address : [address, next], { rebuild: true });
        },
      }),
      value,
      removeBtn(() => put({ ...get(), in: Object.fromEntries(Object.entries(get().in).filter((_, j) => j !== i)) }, { rebuild: true })),
    );
  };

  const conditionRow = (c, i) => {
    const field = `when.${i}`;
    const dot = span({ class: 'lg-check', role: 'img' });
    paints.push(({ check }) => {
      const ok = check(i);
      dot.className = `lg-check ${ok === undefined ? 'open' : ok ? 'yes' : 'no'}`;
      dot.setAttribute('aria-label', t(ok ? 'holds' : 'holdsNot'));
      dot.title = t(ok ? 'holds' : 'holdsNot');
    });
    const remove = removeBtn(() => {
      const { any, list } = conditionsOf(get());
      putConditions(list.filter((_, j) => j !== i), any, { rebuild: true });
    });
    if ('formula' in c) return div({ class: 'lg-line lg-condition' }, dot, formulaInput({ value: c.formula, field, label: t('conversion.formula'), placeholder: t('conditionPlaceholder'), onText: (formula) => putCondition(i, { formula }) }), remove);
    const current = () => conditionsOf(get()).list[i];
    const info = declared(addressFor(c.value));
    return div(
      { class: 'lg-line lg-condition' },
      dot,
      sourceSelect(c.value, (value) => putCondition(i, { ...current(), value, to: firstValue(addressFor(value)) ?? current().to }, { rebuild: true }), field),
      select(
        {
          class: 'sc-select lg-op',
          'aria-label': t('operator'),
          'data-role': 'operator',
          onchange: (e) => {
            const { to, ...rest } = current();
            putCondition(i, { ...rest, is: e.target.value, ...(isUnary(e.target.value) || to === undefined ? {} : { to }) }, { rebuild: true });
          },
        },
        ...OPERATORS.map((op) => option({ value: op, selected: op === c.is }, t(`op.${op}`))),
      ),
      isUnary(c.is) ? span({ class: 'lg-fill' }) : div({ class: 'lg-fill', 'data-role': 'compare' }, valueInput({ value: c.to, info, id: `when-${i}`, label: t('compareWith'), onValue: (to) => putCondition(i, { ...current(), to }) })),
      remove,
    );
  };

  const targetRow = (line, i) => {
    const field = `then.${i}`;
    const kind = conversionOf(line);
    const current = () => get().then[i];
    const command = isCommand(line.to);
    const info = declared(line.to);
    const result = span({ class: 'lg-live', 'data-role': 'result' });
    paints.push(({ met, result: of }) => {
      const { done, value } = of(i);
      const text = !done ? '—' : command && value === null ? '' : preview(value); // a command without a value just runs
      result.textContent = text;
      result.title = value === undefined ? t('writesNothing') : text;
      result.classList.toggle('none', value === undefined);
      result.classList.toggle('held', !met);
    });
    /** Another conversion starts from what the line's addresses declare. */
    const start = (next) => {
      const from = line.from ?? names()[0];
      const base = { to: line.to };
      if (next === 'scale') return { ...base, from, scale: { in: rangeOf(addressFor(from)), out: rangeOf(line.to) } };
      if (next === 'table') return { ...base, from, table: [[firstValue(addressFor(from)) ?? '', info ? emptyValue(info.p, info.root) : '']] };
      if (next === 'formula') return { ...base, formula: from ?? '' };
      if (next === 'text') return { ...base, text: from ? `{${from}}` : '' };
      if (next === 'value') return { ...base, value: firstArgument(line.to) };
      return { ...base, ...(from ? { from } : {}) };
    };
    const conversion = select(
      { class: 'sc-select lg-conversion', 'aria-label': t('conversion'), 'data-role': 'conversion', onchange: (e) => putThen(i, start(e.target.value), { rebuild: true }) },
      ...CONVERSIONS.map((k) => option({ value: k, selected: k === kind }, t(`conversion.${k}`))),
    );
    const from = () => sourceSelect(line.from, (name) => putThen(i, { ...current(), from: name }, { rebuild: true }), field);
    const parts = [];
    if (kind === 'copy') parts.push(from());
    if (kind === 'scale') {
      const end = (side, at) => numberInput(line.scale?.[side]?.[at], t(`scale.${side}.${at}`), (n) => {
        const { scale } = current();
        putThen(i, { ...current(), scale: { ...scale, [side]: (scale[side] ?? [0, 1]).map((x, j) => (j === at ? (n ?? null) : x)) } });
      });
      const digits = numberInput(line.scale?.digits, t('scale.digits'), (n) => {
        const { digits: _, ...scale } = current().scale;
        putThen(i, { ...current(), scale: n === undefined ? scale : { ...scale, digits: Math.max(0, Math.min(6, Math.round(n))) } });
      }, { step: 1, min: 0, max: 6, class: 'sc-input lg-num lg-digits' });
      parts.push(from(), div({ class: 'lg-scale' }, end('in', 0), span('…'), end('in', 1), span({ class: 'lg-arrow' }, '→'), end('out', 0), span('…'), end('out', 1), span({ class: 'lg-digits-label' }, t('scale.digitsShort')), digits));
    }
    if (kind === 'formula') parts.push(formulaInput({ value: line.formula, field, label: t('conversion.formula'), placeholder: t('formulaPlaceholder'), onText: (formula) => putThen(i, { ...current(), formula }) }));
    if (kind === 'text') parts.push(formulaInput({ value: line.text, field, label: t('conversion.text'), placeholder: t('textPlaceholder'), onText: (text) => putThen(i, { ...current(), text }) }));
    if (kind === 'table') parts.push(from());

    const body = [div({ class: 'lg-line lg-how' }, conversion, ...parts)];
    if (kind === 'table') {
      const source = declared(addressFor(line.from));
      const cell = (row, at) =>
        div({ class: 'lg-cell' }, valueInput({ value: line.table[row][at], info: at ? info : source, id: `then-${i}-${row}-${at}`, label: t(at ? 'table.out' : 'table.in'), onEmpty: () => setCell(row, at, ''), onValue: (v) => setCell(row, at, v) }));
      const setCell = (row, at, v) => putThen(i, { ...current(), table: current().table.map((r, j) => (j === row ? r.map((x, k) => (k === at ? v : x)) : r)) });
      body.push(
        div(
          { class: 'lg-table' },
          ...line.table.map((_, row) =>
            div({ class: 'lg-line' }, cell(row, 0), span({ class: 'lg-arrow' }, '→'), cell(row, 1), removeBtn(() => putThen(i, { ...current(), table: current().table.filter((__, j) => j !== row) }, { rebuild: true }))),
          ),
          div(
            { class: 'lg-line' },
            span({ class: 'lg-cell lg-else' }, t('table.else')),
            span({ class: 'lg-arrow' }, '→'),
            div(
              { class: 'lg-cell' },
              valueInput({
                value: line.else,
                info: line.else === undefined ? null : info,
                id: `then-${i}-else`,
                label: t('table.nothing'),
                onEmpty: () => {
                  const { else: _, ...rest } = current();
                  putThen(i, rest);
                },
                onValue: (v) => putThen(i, { ...current(), else: v }),
              }),
            ),
            ctx.ui.IconBtn({ class: 'lg-act', icon: 'plus', title: t('table.add'), onClick: () => putThen(i, { ...current(), table: [...current().table, ['', info ? emptyValue(info.p, info.root) : '']] }, { rebuild: true }) }),
          ),
        ),
      );
    }
    if (kind === 'value') {
      if (info) body.push(recordFormOf(info, line, i, current));
      else if (command && !line.to.includes('#')) body[0].append(span({ class: 'lg-hint lg-fill' }, t('noArgument')));
      else body[0].append(div({ class: 'lg-fill' }, valueInput({ value: line.value === null ? undefined : line.value, info: null, id: `then-${i}`, label: t('fixedValue'), onEmpty: () => putThen(i, { ...current(), value: null }), onValue: (value) => putThen(i, { ...current(), value }) })));
    }
    return div(
      { class: 'lg-target' },
      div(
        { class: 'lg-line' },
        span({ class: 'lg-arrow', 'aria-hidden': 'true' }, ctx.ui.iconEl(command ? 'actions' : 'arrowRight', { size: 11 })),
        addressInput({
          value: line.to ?? '',
          label: t('targetAddress'),
          target: true,
          field,
          onAddress: (to) => {
            // A command is run at a moment, so it makes the rule one that acts once; it starts with its own argument.
            const commanded = isCommand(to);
            const fixed = kind === 'value' || (commanded && !to.includes('#') && !line.to);
            const next = fixed ? { to, value: firstArgument(to) } : { ...current(), to };
            const { hold, ...rest } = get();
            put({ ...(commanded ? { ...rest, once: true } : get()), then: get().then.map((x, j) => (j === i ? next : x)) }, { rebuild: true });
          },
        }),
        result,
        removeBtn(() => put({ ...get(), then: get().then.filter((_, j) => j !== i) }, { rebuild: true })),
      ),
      ...body,
    );
  };

  const recordFormOf = (info, line, i, current) => {
    const form = recordForm(info.p, line.value, {
      root: info.root,
      t: info.t,
      suggest,
      idPrefix: `${uid}-${i}`,
      onChange: (segments, value) => putThen(i, { ...current(), value: applyAtPath(current().value, segments, value) }),
    });
    return div({ class: 'lg-value-form' }, form.el);
  };

  // ── the whole rule ──────────────────────────────────────────────────
  const section = (cls, title, actions, ...rows) => div({ class: `lg-section ${cls}` }, div({ class: 'lg-section-title' }, span(title), ...actions), ...rows);
  const addBtn = (title, onClick) => ctx.ui.IconBtn({ icon: 'plus', size: 'xs', title, onClick });
  const hint = (text) => div({ class: 'lg-hint' }, text);

  const controls = () => [...el.querySelectorAll('input, select, textarea, button')].filter((c) => !c.hidden);
  function render(focus = null) {
    const rule = get();
    const field = el.contains(document.activeElement) ? document.activeElement : changing;
    const at = controls().indexOf(field);
    const next = at + (field?.dataset.role === 'address' ? 1 : 0); // an address is done once it is chosen
    marks = [];
    paints = [];
    learnButtons.clear();
    if (learning && !(learning.name in (rule.in ?? {}))) stopLearning();
    const { any, list } = conditionsOf(rule);
    const mode = segmented({
      options: [
        { value: 'follow', label: t('mode.follow') },
        { value: 'hold', label: t('mode.hold') },
        { value: 'once', label: t('mode.once') },
      ],
      value: rule.hold ? 'hold' : rule.once ? 'once' : 'follow',
      label: t('mode'),
      onChange: (v) => {
        const { once, hold, ...rest } = get();
        put(v === 'follow' ? rest : { ...rest, [v]: true }, { rebuild: true });
      },
    });
    const fade = (name) => ({ type: 'number', minimum: 0, title: t(`schemas.rule.${name}`), description: t(`schemas.rule.${name}.description`), 'x-ui': { widget: 'duration', unit: 's', step: 0.01 } });
    const fades = rule.hold
      ? recordForm({ type: 'object', properties: { fadeIn: fade('fadeIn'), fadeOut: fade('fadeOut') } }, { fadeIn: rule.fadeIn, fadeOut: rule.fadeOut }, { t, idPrefix: `${uid}-fades`, onChange: (segments, value) => put(applyAtPath(get(), segments, value)) }).el
      : null;
    const addCondition = (c) => putConditions([...list, c], any, { rebuild: true, focus: '.lg-when .lg-line:last-of-type [data-role]' });
    el.replaceChildren(
      div({ class: 'lg-mode' }, mode.el, span({ class: 'lg-hint' }, t(rule.once ? (list.length ? 'mode.onceIfHint' : 'mode.onceHint') : rule.hold ? 'mode.holdHint' : 'mode.followHint'))),
      ...(fades ? [div({ class: 'lg-fades' }, fades)] : []),
      section(
        'lg-in',
        t('sources'),
        [
          addBtn(t('addSource'), () => put({ ...get(), in: { ...get().in, [nameFor('', names())]: '' } }, { rebuild: true, focus: '.lg-source-line:last-of-type [data-role="address"]' })),
        ],
        ...(names().length ? names().map(sourceRow) : [hint(t('sourcesEmpty'))]),
      ),
      section(
        'lg-when',
        t('conditions'),
        [
          list.length > 1 ? segmented({ options: [{ value: 'all', label: t('conditions.all') }, { value: 'any', label: t('conditions.any') }], value: any ? 'any' : 'all', label: t('conditions'), onChange: (v) => putConditions(conditionsOf(get()).list, v === 'any', {}) }).el : null,
          addBtn(t('addCondition'), (e) =>
            ctx.ui.openMenu(e.currentTarget, [
              { icon: 'check', label: t('conditions.compare'), onClick: () => addCondition({ value: names()[0] ?? '', is: '=', ...(firstValue(addressFor(names()[0])) === undefined ? {} : { to: firstValue(addressFor(names()[0])) }) }) },
              { icon: 'edit', label: t('conversion.formula'), onClick: () => addCondition({ formula: '' }) },
            ]),
          ),
        ].filter(Boolean),
        ...(list.length ? list.map(conditionRow) : [hint(t(rule.once ? 'conditionsEmptyOnce' : 'conditionsEmpty'))]),
      ),
      section(
        'lg-then',
        t(rule.once ? 'targetsOnce' : 'targets'),
        [addBtn(t('addTarget'), () => put({ ...get(), then: [...get().then, { to: '', ...(names().length ? { from: names()[0] } : {}) }] }, { rebuild: true, focus: '.lg-target:last-of-type [data-role="address"]' }))],
        ...(rule.then.length ? rule.then.map(targetRow) : [hint(t('targetsEmpty'))]),
      ),
    );
    compile();
    syncSources();
    paint();
    // The operator goes on where they were (a touch screen's keyboard stays closed).
    if (focus) el.querySelector(focus)?.focus();
    else if (at >= 0 && matchMedia('(pointer: fine)').matches) {
      // After the event: Tab moves the focus once its field has committed, and finds the old field gone.
      setTimeout(() => el.isConnected && document.activeElement === document.body && controls()[next]?.focus(), 0);
    }
  }

  // A change from outside waits until the operator leaves the field they type in.
  let stale = false;
  const refresh = () => {
    if (el.contains(document.activeElement)) stale = true;
    else {
      stale = false;
      render();
    }
  };
  el.addEventListener('focusout', () => setTimeout(() => stale && refresh(), 0));
  watchDomains();
  const offSchemas = onSchemasChange(() => {
    watchDomains();
    refresh();
  });
  // The Learn buttons come and go with the extensions that offer something.
  let offered = !!contributions('logic.learn').length;
  const offExtensions = onExtensionsChange(() => {
    const now = !!contributions('logic.learn').length;
    if (now === offered) return;
    offered = now;
    if (!now) stopLearning();
    refresh();
  });
  render();

  return {
    el,
    refresh,
    focus: () => el.querySelector(names().length ? '[data-role="address"]' : '.lg-in button')?.focus(),
    dispose: () => {
      offSchemas();
      offExtensions();
      offSuspend?.();
      stopLearning();
      window.removeEventListener('pointerdown', pressed, true);
      for (const type of ['pointerup', 'pointercancel']) window.removeEventListener(type, released, true);
      for (const off of [...watched.values(), ...domains.values()]) off();
      watched.clear();
      domains.clear();
    },
  };
}
