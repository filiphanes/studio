/**
 * What an operator does with an object, made from what its extension declares (import-mapped as `@studio/live-controls`): the
 * Inspector shows it above the object's own form. Nothing here knows an extension.
 *
 *   const live = liveControls(ctx, key, { shows });   null when nothing is declared for the key
 *   live.el / live.update() / live.dispose()
 *
 * - Commands: a button for each one whose input names the object (`x-ui.for`, schema-registry.js commandsFor). It asks the
 *   backend itself: a panel's handler of the same command would act on what that panel shows. Its text is
 *   `commands.<id>.short` of the extension's catalog, else the command's title.
 * - Switches: a button for each boolean declared under the key, lit while it is on. `x-ui.confirm: false` asks for a second
 *   click before it goes off. Its context menu links it to another value (param-links.js), and it is locked while it is.
 * - The other single values: a form of them, each with the same link menu.
 *
 * A channel's own record says what it is, and its values are under `<ext>/<id>`: `channel/media/main` shows those of `media/main`.
 * `shows(name)` leaves out what the object has no use for now (a value's name, a command's `<ext>.<id>`); `update()` asks it again.
 */
import { commandText, commandTitle } from './extensions.js';
import { followHeld } from './held.js';
import { createParamLinks } from './param-links.js';
import { fieldInfo, linkMenuItems, linkSummary, recordForm, shortFieldLabel, suggestFrom } from './schema-form.js';
import { commandsOf, parametersOf } from './schemas.js';

/** Some commands take minutes (a wall gets its arrangement); one that nobody serves fails at once. */
const REPLY_MS = 600_000;

const orderOf = (p) => Number(p['x-ui']?.order ?? 0);

export function liveControls(ctx, key, { shows = () => true } = {}) {
  const { h, Btn, contextMenu, copyText, debounce } = ctx.ui;
  const t = ctx.t;
  const commands = commandsOf(key);
  const values = new Map(); // name → { p, address, t }
  for (const base of [key, /^channel\/([^/]+\/[^/]+)$/.exec(key)?.[1]]) {
    const form = base && parametersOf(base);
    for (const [name, p] of Object.entries(form?.schema.properties ?? {})) if (!values.has(name)) values.set(name, { p, address: `${base}/${name}`, t: form.t });
  }
  if (!commands.length && !values.size) return null;

  const failed = (err) => ctx.toast?.(err.message, 'error');
  const links = createParamLinks(ctx, { t, onError: failed });
  const held = followHeld(ctx);
  const read = (name) => ctx.kv.get(values.get(name).address);
  const write = (name, value) => ctx.kv.write(values.get(name).address, value, { latest: true });
  const copy = async (text) => ctx.toast?.((await copyText(text)) ? t('link.copied', { text }) : text, 'info');

  // ── commands ──
  const actions = commands.map(({ id, arg, icon, confirm }) => {
    const title = commandTitle(id);
    const run = () => ctx.commands.request(id, arg, { timeout: REPLY_MS }).catch((err) => ctx.toast?.(t('commands.failed', { command: title, error: err.message }), 'error'));
    const short = commandText(id, '.short');
    const el = Btn({ icon, label: short ?? title, title: short ? title : (commandText(id, '.description') ?? title), 'aria-label': title, 'data-command': id, confirm, onClick: run });
    return { el, update: () => (el.hidden = !shows(id)) };
  });

  // ── switches ──
  const toggle = (name) => {
    const { p, address, t: own } = values.get(name);
    const link = links.bag(address);
    const label = shortFieldLabel(p, name, own);
    const badge = held.badge(() => [address]).el;
    const el = h('div', { class: 'live-switch', 'data-live': name });
    let drawn = '';
    const update = () => {
      el.hidden = !shows(name);
      const on = (read(name) ?? p.default) === true;
      const driven = linkSummary(link);
      if (drawn === (drawn = JSON.stringify([on, driven]))) return;
      const focused = el.contains(document.activeElement);
      const btn = Btn(
        {
          label,
          title: driven || fieldInfo(p, name, own) || label,
          'aria-label': label,
          'aria-pressed': String(on),
          active: on,
          disabled: !!driven,
          confirm: p['x-ui']?.confirm === !on,
          onClick: () => write(name, !on),
        },
        h('span', { class: 'live-led' }),
      );
      el.replaceChildren(btn, badge);
      if (focused) btn.focus();
    };
    contextMenu(el, () => [{ icon: 'copy', label: t('link.copyAddress'), title: address, onClick: () => copy(address) }, '-', ...linkMenuItems(link, { anchor: el })]);
    link.subscribe(update, el);
    return { el, update };
  };
  const names = [...values.keys()].sort((a, b) => orderOf(values.get(a).p) - orderOf(values.get(b).p));
  const switches = names.filter((name) => values.get(name).p.type === 'boolean').map(toggle);

  // ── the other values ──
  const fields = names.filter((name) => values.get(name).p.type !== 'boolean');
  const typed = new Map(); // name → a text that is being typed
  const flush = () => {
    for (const [name, value] of typed) write(name, value);
    typed.clear();
  };
  const settle = debounce(flush, 180);
  const suggest = suggestFrom((endpoint, data) => ctx.bus.request(endpoint, data), { kv: ctx.kv, labels: { none: t('common.noMatches'), down: t('common.backendDown') } });
  const asks = (endpoint) => fields.find((name) => [values.get(name).p['x-ui']?.pick, values.get(name).p['x-ui']?.suggest].includes(endpoint));
  const all = () => Object.fromEntries(fields.map((name) => [name, read(name)]));
  const form =
    fields.length > 0 &&
    recordForm({ type: 'object', properties: Object.fromEntries(fields.map((name) => [name, values.get(name).p])) }, all(), {
      t: values.get(fields[0]).t,
      idPrefix: `live-${ctx.instanceId}`,
      shows: (name) => !!shows(name),
      link: ([name]) => links.bag(values.get(name).address),
      copy,
      suggest: (endpoint, q) => suggest(endpoint, q, { address: values.get(asks(endpoint)).address }),
      onChange: ([name], value) => {
        const { type } = values.get(name).p;
        if (typeof value !== 'string') return write(name, value);
        typed.set(name, value === '' && Array.isArray(type) ? null : value); // an emptied text that may be null is none
        settle();
      },
    });

  const bar = (parts) => parts.length > 0 && h('div', { class: 'live-buttons' }, parts.map((part) => part.el));
  const el = h('div', { class: 'live-controls' }, ...[bar(actions), bar(switches), form && form.el].filter(Boolean));
  const update = () => {
    for (const part of [...actions, ...switches]) part.update();
    if (form && !typed.size) form.set(all());
  };
  const offs = names.map((name) => ctx.kv.watch(values.get(name).address, update));
  update();
  return {
    el,
    update,
    dispose() {
      settle.cancel();
      flush(); // the last text is written while the panel's scope is still alive
      for (const off of offs) off();
      links.dispose();
    },
  };
}
