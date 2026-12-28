/**
 * What a panel of processors needs: which one is shown, the form for a new one, and the processor followed. A panel shows one at a time, in
 * a view of its own (`ctx.openView`), so no control on the screen can reach another than the one shown.
 */
import { idFrom } from '@studio/keyexpr';

const CSS = `
.nv { height:100%; min-height:0; }
.nv [hidden], .nv-setup [hidden], .nv-setup[hidden], .nv[hidden] { display:none !important; }
.nv-setup { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:10px; height:100%; overflow:auto; padding:16px; text-align:center; color:var(--text-dim); }
.nv-setup b { color:var(--text); }
.nv-setup form { display:flex; flex-wrap:wrap; align-items:end; justify-content:center; gap:8px; }
.nv-setup label { display:grid; gap:3px; font-size:11px; text-align:left; }
.nv-setup input { width:180px; }
.nv-setup input, .nv-setup .sc-btn { height:max(32px, var(--target)); }
.nv-setup input[aria-invalid] { outline:1px solid var(--err); }
.nv-setup [role=alert] { color:var(--err-text); }
.nv-setup [role=alert]:empty { display:none; }
.nv-found { display:flex; flex-direction:column; gap:1px; }
`;
/** Sending or checking a large screen takes a while; its progress is shown. */
const LONG_MS = 600_000;

/** A panel of the processors there are: the header's choice of one with its menu, and `open(el, ctx, id)` for the one shown. */
export function processorPanel(container, ctx, open) {
  const { t } = ctx;
  ctx.ui.injectCss('novastar', CSS);
  let id = ctx.state.get()?.channel ?? null;
  let view = null;
  let records = null; // not read yet
  const body = ctx.ui.h('div', { class: 'nv' });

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
    ext: 'novastar',
    value: id,
    onChange: choose,
    title: t('processor.choose'),
    menu: true,
    labels: { menu: t('processor.menu'), rename: t('processor.rename'), renamePrompt: t('processor.name'), remove: t('processor.remove') },
    addItems: () => [{ icon: 'plus', label: t('processor.add'), onClick: () => setup.add() }],
    menuAfter: ({ channel }) => (channel ? [{ icon: 'edit', label: t('processor.edit'), onClick: () => setup.edit(channel) }] : []),
  });
  const setup = setupForm(ctx, { list: () => records?.list() ?? [], onDone: choose, onChange: () => render() });
  container.append(body, setup.el);
  const render = () => {
    const shown = setup.open || (!!records && ctx.backend.online && !records.list().length);
    setup.el.hidden = !shown;
    body.hidden = shown;
  };
  if (id !== null) show(id);
  const following = ctx.ui.followChannels(ctx, picker, {
    ext: 'novastar',
    current: () => id,
    onSelect: (next) => {
      records = following;
      show(next);
      render();
    },
    onSettle: () => {
      records = following;
      render();
    },
  });
  ctx.backend.onChange(render);
  ctx.commands.context(() => ({ channel: id }));
  render();
}

/** The form in the place of a panel: another processor, or another address of one there is. */
function setupForm(ctx, { list, onDone, onChange }) {
  const { h, Btn } = ctx.ui;
  const { t } = ctx;
  let state = ''; // '', 'add' or 'edit'
  let edited = null;
  const field = (attrs) => {
    const input = h('input', { class: 'sc-input', type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: false, ...attrs });
    input.setAttribute('autocorrect', 'off');
    return input;
  };
  const error = h('div', { role: 'alert', id: `nv-error-${ctx.instanceId}` });
  const refuse = (text) => {
    error.textContent = text;
    if (!text) return address.removeAttribute('aria-invalid');
    address.setAttribute('aria-invalid', 'true');
    address.focus();
  };
  const name = field({ name: 'name', maxlength: 40, placeholder: 'LED' });
  const address = field({ name: 'address', required: true, enterkeyhint: 'go', placeholder: '192.168.0.10', 'aria-describedby': error.id });
  address.addEventListener('input', () => refuse(''));
  const naming = h('label', {}, t('processor.name'), name);
  const cancel = Btn({ label: t('cancel'), onClick: () => close() });
  const form = h('form', {}, h('label', {}, t('processor.address'), address), naming, h('button', { class: 'sc-btn sc-btn-primary', type: 'submit' }, t('processor.connect')), cancel);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    connect(address.value.trim(), name.value.trim() || 'LED');
  });

  /** The hub looks at the address before it takes the record, and says what is wrong with it. */
  async function connect(address, name) {
    const id = state === 'edit' ? edited.id : idFrom(name, list().map((one) => one.id), { fallback: 'led' });
    try {
      if (state === 'edit') await ctx.kv.put(`channel/novastar/${id}`, { address }, { merge: true });
      else await ctx.kv.put(`channel/novastar/${id}`, { name, order: (list().at(-1)?.order ?? -1) + 1, address }, { create: true });
    } catch (err) {
      return refuse(err.message);
    }
    onDone(id);
  }

  const found = h('div', { class: 'nv-found', role: 'status' });
  const find = Btn({
    label: t('processor.find'),
    icon: 'search',
    title: t('processor.find.title'),
    onClick: async () => {
      find.disabled = true;
      found.replaceChildren(t('processor.finding'));
      try {
        const { processors } = await ctx.bus.request('novastar/@discover', { network: true, usb: true }, { timeout: 10_000 });
        const rest = processors.filter((one) => !list().some((record) => record.address === one.address));
        found.replaceChildren(
          ...(rest.length ? rest.map((one) => Btn({ label: [one.model, t(`processor.kind.${one.kind}`), one.address].filter(Boolean).join(' · '), onClick: () => connect(one.address, name.value.trim() || one.model || 'LED') })) : [t('processor.none')]),
        );
      } catch (err) {
        found.replaceChildren(err.message);
      }
      find.disabled = false;
    },
  });
  const title = h('b', {}, t('processor.unset'));
  cancel.hidden = true;
  const el = h('div', { class: 'nv-setup', hidden: true }, title, t('processor.hint'), form, error, find, found);

  function draw(next, record = null) {
    state = next;
    edited = record;
    title.textContent = state === 'edit' ? t('processor.edit.title', { name: record.name || record.id }) : state ? t('processor.add.title') : t('processor.unset');
    cancel.hidden = !state;
    naming.hidden = state === 'edit'; // the menu renames
    address.value = record?.address ?? '';
    name.value = '';
    found.replaceChildren();
    refuse('');
    onChange();
    if (state) address.focus();
  }
  const close = () => state && draw('');
  return {
    el,
    get open() {
      return state !== '';
    },
    add: () => draw('add'),
    edit: (record) => draw('edit', record),
    close,
  };
}

/**
 * The processor `id`, followed: `{ el, key(name), get(name), status, usable, busy, run(command, arg), set(name, value) }`. `el` holds the banner over the
 * view's body. While it is away, or busy with something long, controls are disabled. `onChange(name)` runs after any of its keys changed.
 */
export function followProcessor(ctx, id, onChange) {
  const { Banner, h } = ctx.ui;
  const { t } = ctx;
  const values = {};
  const el = h('div');
  const key = (name) => `novastar/${id}/${name}`;
  const processor = {
    id,
    el,
    key,
    get: (name) => values[name],
    get status() {
      return values.status ?? {};
    },
    get usable() {
      return ctx.backend.online && processor.status.state === 'online' && !values.job;
    },
    get busy() {
      return values.job ?? null;
    },
    set: (name, value, options) => ctx.kv.write(key(name), value, options),
    /** Runs a command on this processor; a failure is shown. Resolves with its reply, or null. */
    run: (command, arg = {}) =>
      ctx.commands.request(`novastar.${command}`, { channel: id, ...arg }, { timeout: LONG_MS }).then(
        (reply) => reply ?? {},
        (err) => (ctx.toast(`${t(`commands.${command}`)}: ${err.message}`, 'error'), null),
      ),
  };
  let shown = '';
  const banner = () => {
    const { state, address, error, unread, cards } = processor.status;
    const job = values.job?.what === 'check' ? null : values.job; // that one is shown in its button
    const [level, text] = !ctx.backend.online
      ? ['warn', t('state.backend')]
      : !state
        ? ['', '']
        : state === 'offline' || (state === 'connecting' && error)
          ? ['warn', t('state.offline', { address, error: error || '—' })]
          : state !== 'online'
            ? ['info', t(`state.${state}`, { address })]
            : job
              ? ['info', t('state.job', { what: t(`commands.${job.what}`), done: job.done, total: job.total })]
              : unread
                ? ['warn', t('state.unread', { error: unread })]
                : cards === false
                  ? ['warn', t('state.noCards')]
                  : ['', ''];
    if (level + text === shown) return;
    shown = level + text;
    el.replaceChildren(...(text ? [Banner({ level, icon: level === 'info' ? null : 'warning' }, text)] : []));
  };
  const changed = ctx.ui.rafThrottle(() => {
    banner();
    onChange();
  });
  ctx.kv.watch(key('*'), (at, value) => {
    values[at.split('/')[2]] = value ?? undefined;
    changed();
  });
  ctx.backend.onChange(changed);
  changed();
  return processor;
}

/** The color of a port: neighbours are far apart on the circle. */
export const portColor = (port, light = 40) => `hsl(${(port * 137 + 70) % 360} 48% ${light}%)`;
