/**
 * DMX Faders panel: one universe (a channel `channel.dmx.<id>`, picked in the header when there are several).
 *
 * State is the interface: a fader writes its parameter (`dmx.<id>.ch.<n>`, `dmx.<id>.master`) with kv.set
 * (latest-wins), BLACKOUT writes `dmx.blackout`; FULL/CLEAR are backend commands. The faders follow the parameter
 * keys (so every station shows the same levels) and the meters follow the backend's computed output stream
 * `dmx.<id>.output` (one byte per channel). Several copies of the panel can run side by side.
 */
export const icon = 'faders'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
const instances = new WeakMap();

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
      const send = rafThrottle((v) => ctx.kv.set(`dmx.${id}.ch.${i + 1}`, v).catch((err) => ctx.toast?.(err.message, 'error')));
      fader.addEventListener('input', (e) => send(e.detail.value));
      strips.push({ fader, meter, out, strip });
      bank.append(strip);
    }
  };

  // Blackout is a parameter (an absolute change): the toggle writes it; FULL/CLEAR are relative → commands.
  const boToggle = h('sc-toggle', { variant: 'red', title: t('blackoutTitle') }, t('blackout'));
  boToggle.addEventListener('change', (e) => ctx.kv.put('dmx.blackout', !!e.detail.checked).catch((err) => ctx.toast?.(err.message, 'error')));
  const runAll = (command) => ctx.commands.run(`dmx.${command}`, { channel: id });
  const fullBtn = h('sc-toggle', { momentary: '', variant: 'green', title: t('fullTitle') }, t('full'));
  fullBtn.addEventListener('press', () => runAll('full'));
  const clearBtn = h('sc-toggle', { momentary: '', title: t('clearTitle') }, t('clear'));
  clearBtn.addEventListener('press', () => runAll('clear'));
  const gm = h('sc-fader', { label: t('gm'), format: 'pct', default: '1', value: '1', wheel: '' });
  const sendGm = rafThrottle((v) => ctx.kv.set(`dmx.${id}.master`, v).catch((err) => ctx.toast?.(err.message, 'error')));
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

  // Header: the universe picker (only with several universes), then quick full/clear. Blackout lives only in the
  // master column — one control for one meaning, big and red, not duplicated where a misclick finds it.
  const picker = ctx.header.addSelect({ title: t('universeTitle'), onChange: (v) => select(v) });
  picker.el.hidden = true;
  ctx.header.addButton({ icon: 'arrowUp', label: t('full'), title: t('fullTitle'), onClick: () => runAll('full') });
  ctx.header.addButton({ icon: 'reset', label: t('clear'), title: t('clearTitle'), onClick: () => runAll('clear') });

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
    const name = cfg?.name && universes.size > 1 ? `${cfg.name} · ` : '';
    nodeLabel.textContent = `${name}${t('node', { u })}${where ? ` · ${where}` : ''}`;
  };

  const renderPicker = () => {
    picker.setOptions([...universes].map(([uid, c]) => ({ value: uid, label: c?.name || uid })));
    picker.value = id;
    picker.el.hidden = universes.size < 2;
  };

  /** Follow one universe: its config, its parameter keys and its output stream. */
  function select(next) {
    for (const off of offs.splice(0)) off();
    id = next;
    ctx.state.set({ channel: id });
    cfg = universes.get(id) ?? null;
    output = null;
    buildStrips(Math.max(1, Math.min(512, Number(cfg?.channels) || 8)));
    master = 1;
    gm.value = 1;
    renderNodeLabel();
    renderPicker();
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
    if (!universes.has(id) && universes.size) return select(universes.keys().next().value);
    if (uid === id) {
      const channels = Math.max(1, Math.min(512, Number(value?.channels) || 8));
      cfg = value ?? null;
      if (channels !== CH) select(id);
      else renderNodeLabel();
    }
    renderPicker();
  });
  ctx.kv.watch('dmx.blackout', (_key, value) => {
    blackout = !!value;
    boToggle.checked = blackout;
    root.classList.toggle('blackout', blackout);
    scheduleRefresh();
  });
  // The backend's status record says whether the driver runs.
  ctx.kv.watch('ext.dmx', (_key, value) => root.classList.toggle('offline', value?.status !== 'running'));

  select(id);
  instances.set(container, { dispose: () => offs.splice(0).forEach((off) => off()) });
}

export function unmount(container) {
  instances.get(container)?.dispose();
  instances.delete(container);
}
