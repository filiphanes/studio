/**
 * DMX Faders panel: one universe (a channel `channel.dmx.<id>`, picked in the header).
 *
 * State is the interface: a fader writes its parameter (`dmx.<id>.ch.<n>`, `dmx.<id>.master`) latest-wins
 * (latest-wins), BLACKOUT writes `dmx.blackout`; FULL/CLEAR are backend commands. FULL and CLEAR move the whole
 * rig, so they live once, in the master column, behind a press-and-hold sweep; BLACKOUT is the instant panic
 * toggle. The header's universe picker adds, configures and removes universes (the record follows the manifest's
 * `channel.dmx.*` schema). The faders follow the parameter keys (so every station shows the same levels) and the
 * meters follow the backend's computed output stream `dmx.<id>.output` (one byte per channel). Several copies of
 * the panel can run side by side.
 */
export const icon = 'faders'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { applyAtPath, validate } from '@studio/schema-registry';
import { recordForm } from '@studio/schema-form';
import { schemaFor, schemaT } from '@studio/schemas';
import { idFrom } from '@studio/subject';

const CSS = `
.dmx { display:flex; height:100%; min-height:220px; container-type:size; position:relative; }
.dmx-bank { flex:1; display:flex; gap:0; padding:3px; min-width:0; overflow-x:auto; }
.dmx-strip { flex:1 1 0; max-width:none; display:flex; flex-direction:column; align-items:center; gap:0; padding:5px 3px;
  background:var(--panel-2); border:1px solid var(--border); border-radius:0; min-height:0; }
.dmx-strip.hot { border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); }
.dmx-ch { font:700 10.5px/1 var(--mono); color:var(--text-faint); letter-spacing:.05em; }
.dmx-fwrap { flex:1; min-height:0; display:flex; gap:0; align-items:stretch; width:100%; justify-content:center; }
.dmx-fwrap sc-fader { height:100%; min-height:0; }
.dmx-fwrap sc-meter { width:5px; height:auto; margin:30px 0 22px; min-height:0; }
.dmx-out { font:600 10.5px/1 var(--mono); color:var(--text-dim); }
.dmx-master { width:150px; flex:none; display:flex; flex-direction:column; gap:1px; padding:6px; border-left:1px solid var(--border); background:var(--panel); min-height:0; }
.dmx-master h4 { margin:0; font:700 9.5px/1 var(--sans); letter-spacing:.16em; color:var(--text-faint); }
.dmx-master sc-toggle { --h:32px; }
.dmx-master sc-toggle[variant=red] { --h:44px; }
.dmx-btnrow { display:flex; gap:1px; } .dmx-btnrow sc-toggle { flex:1; }
/* Press-and-hold sweep on the shadow button (ui-kit holdable paints --hold and adds .holding). */
.dmx-master sc-toggle.holding::part(button) { color:#fff; background: color-mix(in srgb, var(--err) calc(var(--hold, 0) * 65%), var(--header-2)); }
.dmx-gm { flex:1; min-height:90px; display:flex; justify-content:center; padding-top:4px; }
.dmx-gm sc-fader { --fader-color:var(--accent); height:100%; }
.dmx-offline { position:absolute; left:6px; right:6px; top:6px; z-index:3; display:none; align-items:center; gap:7px; padding:5px 8px; border-radius:0;
  background:color-mix(in srgb, var(--warn) 16%, var(--bg)); border:1px solid color-mix(in srgb, var(--warn) 55%, transparent); color:var(--warn); font:700 11px/1.2 var(--sans); letter-spacing:.06em; }
.dmx.offline .dmx-offline { display:flex; }
.dmx.offline .dmx-strip, .dmx.offline .dmx-gm { opacity:.6; }
.dmx.blackout { outline:2px solid var(--err); outline-offset:-2px; }
.dmx.blackout .dmx-strip, .dmx.blackout .dmx-gm { opacity:.45; }
.dmx.blackout .dmx-fwrap sc-meter { opacity:.35; }
@container (max-width: 560px) {
  .dmx { flex-direction:column; }
  .dmx-master { width:auto; flex-direction:row; flex-wrap:wrap; align-items:center; border-left:0; border-top:1px solid var(--border); }
  .dmx-gm, .dmx-master h4 { display:none; }
  .dmx-master sc-toggle[variant=red] { --h:32px; }
}
`;

export function mount(container, ctx) {
  const { h, rafThrottle } = ctx.ui;
  const { t } = ctx;
  const saved = ctx.state.get() ?? {};
  let id = typeof saved.channel === 'string' ? saved.channel : 'main';
  let cfg = null;
  let CH = 0;
  let strips = [];
  let levels = [];
  let master = 1;
  let blackout = false;
  let output = null; // the backend's last output frame (Uint8Array), or null until one arrives
  const universes = new Map(); // channel id → config
  const offs = [];

  const offline = h('div', { class: 'dmx-offline' }, h('sc-led', { state: 'warn', pulse: '' }), t('offline'));
  const bank = h('div', { class: 'dmx-bank' });

  const buildStrips = (n) => {
    CH = n;
    strips = [];
    levels = new Array(CH).fill(0);
    bank.replaceChildren();
    for (let i = 0; i < CH; i++) {
      const fader = h('sc-fader', { label: t('ch', { n: i + 1 }), format: 'dmx', default: '0', wheel: '' });
      const meter = h('sc-meter', { title: t('outputTitle') });
      const out = h('div', { class: 'dmx-out' }, '000');
      const strip = h('div', { class: 'dmx-strip' }, h('div', { class: 'dmx-ch' }, String(i + 1).padStart(2, '0')), h('div', { class: 'dmx-fwrap' }, fader, meter), out);
      const send = rafThrottle((v) => ctx.kv.write(`dmx.${id}.ch.${i + 1}`, v, { latest: true }));
      fader.addEventListener('input', (e) => send(e.detail.value));
      strips.push({ fader, meter, out, strip });
      bank.append(strip);
    }
  };

  // Blackout is a parameter (an absolute change): the toggle writes it, instantly (the panic control).
  // FULL/CLEAR are relative changes of the whole rig → commands, behind a press-and-hold so a misclick cannot
  // drive every channel of the universe.
  const boToggle = h('sc-toggle', { variant: 'red', title: t('blackoutTitle') }, t('blackout'));
  boToggle.addEventListener('change', (e) => ctx.kv.write('dmx.blackout', !!e.detail.checked));
  const runAll = (command) => ctx.commands.run(`dmx.${command}`, { channel: id });
  const fullBtn = h('sc-toggle', { momentary: '', variant: 'green', title: t('fullTitle'), 'data-dmx': 'full' }, t('full'));
  ctx.ui.holdable(fullBtn, { onConfirm: () => runAll('full') });
  const clearBtn = h('sc-toggle', { momentary: '', title: t('clearTitle'), 'data-dmx': 'clear' }, t('clear'));
  ctx.ui.holdable(clearBtn, { onConfirm: () => runAll('clear') });
  // FULL/CLEAR have no default keys but can be assigned in the Commands panel; their tooltips follow.
  const syncTitles = () => {
    fullBtn.setAttribute('title', ctx.commands.titleFor(t('fullTitle'), 'dmx.full'));
    clearBtn.setAttribute('title', ctx.commands.titleFor(t('clearTitle'), 'dmx.clear'));
  };
  syncTitles();
  ctx.commands.onChange(syncTitles); // released with the panel's ctx
  const gm = h('sc-fader', { label: t('gm'), format: 'pct', default: '1', value: '1', wheel: '' });
  const sendGm = rafThrottle((v) => ctx.kv.write(`dmx.${id}.master`, v, { latest: true }));
  gm.addEventListener('input', (e) => sendGm(e.detail.value));

  const nodeLabel = h('h4', {}, t('node', { u: 0 }));

  const root = h(
    'div',
    { class: 'dmx' },
    h('style', {}, CSS),
    offline,
    bank,
    h(
      'div',
      { class: 'dmx-master' },
      h('h4', {}, t('master')),
      boToggle,
      h('div', { class: 'dmx-btnrow' }, fullBtn, clearBtn),
      h('div', { class: 'dmx-gm' }, gm),
      nodeLabel,
    ),
  );
  container.append(root);

  // Header: the universe picker. One control for one meaning — FULL/CLEAR exist only in the master column,
  // where their press-and-hold sweep protects the whole rig. The picker menu adds, configures and removes
  // universes (channel.dmx.<id>), so a rig is set up without opening the KV Browser.
  const picker = ctx.ui.channelPicker(ctx, {
    ext: 'dmx',
    value: id,
    onChange: (next) => select(next),
    title: t('universeTitle'),
    hideWhenSingle: false,
    menu: true,
    labels: {
      rename: t('universe.rename'),
      renamePrompt: t('universe.name'),
      remove: t('universe.remove'),
      menu: t('universe.menu'),
      error: t('writeError'),
    },
    addItems: () => [{ icon: 'plus', label: t('universe.add'), onClick: addUniverse }],
    menuAfter: (api) => [{ icon: 'sliders', label: t('universe.configure'), onClick: () => configureUniverse(api.get(api.value)) }],
    rename: renameUniverse,
    remove: removeUniverse,
  });

  /** The manifest's four fields, without the picker's synthetic id and without an empty Art-Net target. */
  function channelRecord(record, base = {}) {
    const out = {
      ...base,
      name: String(record.name ?? '').trim(),
      universe: Math.max(0, Math.min(32767, Math.round(Number(record.universe) || 0))),
      channels: Math.max(1, Math.min(512, Math.round(Number(record.channels) || 8))),
    };
    const target = String(record.target ?? '').trim();
    if (target) out.target = target;
    else delete out.target;
    return out;
  }

  /** One dialog for add and configure: the manifest's `channel.dmx.*` schema rendered by the shared form. */
  function openUniverseDialog({ title, okLabel, record, onConfirm }) {
    const hit = schemaFor('channel.dmx.main');
    if (!hit) return void ctx.toast(t('universe.noSchema'), 'error');
    let value = { ...record };
    const form = recordForm(hit.schema, value, {
      root: hit.root,
      t: schemaT('dmx'),
      idPrefix: `dmx-universe-${ctx.instanceId}`,
      onChange: (segments, next) => (value = applyAtPath(value, segments, next)),
    });
    const titleId = `dmx-universe-${ctx.instanceId}-title`;
    const cancel = h('button', { type: 'button', class: 'sc-btn', onclick: () => dlg.close() }, t('common.cancel'));
    const ok = h('button', { type: 'submit', class: 'sc-btn sc-btn-primary' }, okLabel);
    const dlg = h(
      'dialog',
      { class: 'sc-dialog', 'aria-labelledby': titleId },
      h(
        'form',
        { method: 'dialog', class: 'sc-dialog-form' },
        h('div', { class: 'sc-dialog-head' }, h('h2', { id: titleId }, title)),
        h('div', { class: 'sc-dialog-body' }, form.el),
        h('div', { class: 'sc-dialog-actions' }, cancel, ok),
      ),
    );
    dlg.firstElementChild.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = String(value.name ?? '').trim();
      const errors = validate(value, hit.schema, hit.root);
      if (!name) errors.push({ path: ['name'], rule: 'required' });
      if (errors.length) return form.showErrors(errors);
      onConfirm({ ...value, name });
      dlg.close();
    });
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    const first = form.el.querySelector('input');
    first?.focus();
    first?.select();
  }

  function nextUniverse(list) {
    return list.reduce((max, c) => Math.max(max, Number(c.universe) + 1 || 0), 0);
  }

  function addUniverse() {
    const list = picker.channels;
    const universe = nextUniverse(list);
    openUniverseDialog({
      title: t('universe.add'),
      okLabel: t('universe.create'),
      record: { name: t('universe.defaultName', { n: Math.max(1, universe) }), universe, channels: 8 },
      onConfirm: (record) => {
        const uid = idFrom(record.name, list.map((c) => c.id), { max: 40, fallback: 'universe' });
        const next = channelRecord(record);
        ctx.kv.write(`channel.dmx.${uid}`, next, { message: t('writeError') });
        // Select it before the channel watch delivers: the picker carries the record and `select` follows.
        picker.setChannels([...list, { ...next, id: uid }]);
        picker.select(uid);
      },
    });
  }

  function configureUniverse(rec) {
    if (!rec) return;
    const { id: _id, ...base } = rec;
    openUniverseDialog({
      title: t('universe.configure'),
      okLabel: t('common.save'),
      record: base,
      onConfirm: (record) => ctx.kv.write(`channel.dmx.${rec.id}`, channelRecord(record, base), { message: t('writeError') }),
    });
  }

  async function renameUniverse(rec) {
    const name = await ctx.ui.promptDialog({
      title: t('universe.rename'),
      label: t('universe.name'),
      value: rec.name ?? '',
      okLabel: t('common.save'),
      cancelLabel: t('common.cancel'),
    });
    if (name == null) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === rec.name) return;
    const { id: _id, ...base } = rec;
    ctx.kv.write(`channel.dmx.${rec.id}`, { ...base, name: trimmed }, { message: t('writeError') });
  }

  async function removeUniverse(rec) {
    const list = picker.channels;
    if (list.length <= 1) return void ctx.toast(t('universe.keepOne'), 'warn');
    const ok = await ctx.ui.confirmDialog({
      title: t('universe.remove'),
      message: t('universe.removeConfirm', { name: rec.name || rec.id }),
      okLabel: t('common.remove'),
      cancelLabel: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    const rest = list.filter((c) => c.id !== rec.id);
    await ctx.kv.write(`channel.dmx.${rec.id}`, undefined, { message: t('writeError') });
    if (rec.id === id && rest[0]) {
      picker.setValue(rest[0].id);
      select(rest[0].id);
    }
  }

  const refreshOutput = () => {
    for (let i = 0; i < CH; i++) {
      const strip = strips[i];
      // The backend's frame is the truth; until one arrives, the same formula from the parameters.
      const byte = output && i < output.length ? output[i] : blackout ? 0 : Math.round(levels[i] * master * 255);
      strip.meter.value = byte / 255;
      strip.out.textContent = String(byte).padStart(3, '0');
      strip.strip.classList.toggle('hot', levels[i] > 0);
    }
  };
  const scheduleRefresh = rafThrottle(refreshOutput);

  const renderNodeLabel = () => {
    const where = cfg?.target || '';
    const u = Number(cfg?.universe ?? 0);
    const name = cfg?.name && picker.channels.length > 1 ? `${cfg.name} · ` : '';
    nodeLabel.textContent = `${name}${t('node', { u })}${where ? ` · ${where}` : ''}`;
  };

  /** Follow one universe: its config, its parameter keys and its output stream. */
  function select(next) {
    if (!next) return;
    for (const off of offs.splice(0)) off();
    id = next;
    ctx.state.set({ channel: id });
    cfg = picker.get(id) ?? null;
    output = null;
    buildStrips(Math.max(1, Math.min(512, Number(cfg?.channels) || 8)));
    master = 1;
    gm.value = 1;
    renderNodeLabel();
    offs.push(
      ctx.kv.watch(`dmx.${id}.>`, (key, value) => {
        const parts = key.split('.');
        if (parts[2] === 'master') {
          master = value === undefined ? 1 : Number(value);
          gm.value = master;
        } else if (parts[2] === 'ch') {
          const i = Number(parts[3]) - 1;
          if (i >= 0 && i < CH) {
            levels[i] = value === undefined ? 0 : Number(value);
            strips[i].fader.value = levels[i];
          }
        }
        scheduleRefresh();
      }),
      ctx.bus.subscribe(`dmx.${id}.output`, (frame) => {
        if (!(frame instanceof Uint8Array)) return;
        output = frame;
        scheduleRefresh();
      }),
    );
    refreshOutput();
  }

  ctx.kv.watch('channel.dmx.*', (key, value) => {
    const uid = key.slice('channel.dmx.'.length);
    if (value === undefined) universes.delete(uid);
    else universes.set(uid, value);
    picker.setChannels([...universes].map(([id, cfg]) => ({ ...cfg, id })));
    if (uid === id) {
      const next = picker.get(uid);
      const channels = Math.max(1, Math.min(512, Number(next?.channels) || 8));
      cfg = next ?? null;
      if (channels !== CH) select(id);
      else renderNodeLabel();
    }
  });
  ctx.kv.watch('dmx.blackout', (_key, value) => {
    blackout = !!value;
    boToggle.checked = blackout;
    root.classList.toggle('blackout', blackout);
    scheduleRefresh();
  });
  // The backend's status record says whether the driver runs.
  ctx.backend.onChange((up) => root.classList.toggle('offline', !up));

  select(id);
  return () => offs.splice(0).forEach((off) => off());
}
