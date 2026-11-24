/**
 * DMX Faders panel (exposed as ./DmxFadersPanel).
 *
 * Contract: mount(container, ctx) / unmount(container). Instances are tracked
 * per container, so several copies of the panel can run side by side.
 * Everything comes from ctx: ctx.bus (scoped shared busClient), ctx.ui
 * (shared uiKit), and ctx.header (pane header controls).
 */
const instances = new WeakMap();

const CSS = `
.dmx { display:flex; height:100%; min-height:220px; container-type:size; position:relative; }
.dmx-bank { flex:1; display:flex; gap:4px; padding:10px; min-width:0; overflow-x:auto; }
.dmx-strip { flex:1 0 50px; max-width:84px; display:flex; flex-direction:column; align-items:center; gap:6px; padding:8px 4px 8px;
  background:linear-gradient(#202227,#1b1c20); border:1px solid var(--border); border-radius:4px; min-height:0; }
.dmx-strip.hot { border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); }
.dmx-ch { font:700 10px/1 var(--mono); color:var(--text-faint); letter-spacing:.05em; }
.dmx-fwrap { flex:1; min-height:0; display:flex; gap:5px; align-items:stretch; width:100%; justify-content:center; }
.dmx-fwrap sc-fader { height:100%; min-height:0; }
.dmx-fwrap sc-meter { width:5px; height:auto; margin:30px 0 22px; min-height:0; }
.dmx-out { font:600 10px/1 var(--mono); color:var(--text-dim); }
.dmx-master { width:168px; flex:none; display:flex; flex-direction:column; gap:8px; padding:10px; border-left:1px solid var(--border); background:var(--panel); min-height:0; }
.dmx-master h4 { margin:0; font:700 9px/1 var(--sans); letter-spacing:.16em; color:var(--text-faint); }
.dmx-master sc-toggle { --h:34px; }
.dmx-master sc-toggle[variant=red] { --h:46px; }
.dmx-btnrow { display:flex; gap:6px; } .dmx-btnrow sc-toggle { flex:1; }
.dmx-gm { flex:1; min-height:90px; display:flex; justify-content:center; padding-top:4px; }
.dmx-gm sc-fader { --fader-color:#f59e0b; height:100%; }
.dmx-offline { position:absolute; left:10px; right:10px; top:10px; z-index:3; display:none; align-items:center; gap:8px; padding:6px 10px; border-radius:4px;
  background:color-mix(in srgb, var(--warn) 16%, var(--bg)); border:1px solid color-mix(in srgb, var(--warn) 55%, transparent); color:var(--warn); font:700 11px/1.2 var(--sans); letter-spacing:.06em; }
.dmx.offline .dmx-offline { display:flex; }
.dmx.offline .dmx-strip, .dmx.offline .dmx-gm { opacity:.6; }
.dmx.blackout { box-shadow: inset 0 0 0 3px var(--err); }
.dmx.blackout .dmx-strip, .dmx.blackout .dmx-gm { opacity:.45; }
.dmx.blackout .dmx-fwrap sc-meter { opacity:.35; }
@container (max-width: 560px) {
  .dmx { flex-direction:column; }
  .dmx-master { width:auto; flex-direction:row; flex-wrap:wrap; align-items:center; border-left:0; border-top:1px solid var(--border); }
  .dmx-gm, .dmx-master h4 { display:none; }
  .dmx-master sc-toggle[variant=red] { --h:34px; }
}
`;

export function mount(container, ctx) {
  const { h, rafThrottle } = ctx.ui;
  const { t } = ctx;
  const CH = 8;
  const strips = [];
  const levels = new Array(CH).fill(0);
  let master = 1;
  let blackout = false;
  let universe = 0;
  let target = null;

  const offline = h('div', { class: 'dmx-offline' }, h('sc-led', { state: 'warn', pulse: '' }), t('offline'));
  const bank = h('div', { class: 'dmx-bank' });

  for (let i = 0; i < CH; i++) {
    const fader = h('sc-fader', { label: t('ch', { n: i + 1 }), format: 'dmx', default: '0', wheel: '' });
    const meter = h('sc-meter', { title: t('outputTitle') });
    const out = h('div', { class: 'dmx-out' }, '000');
    const strip = h('div', { class: 'dmx-strip' }, h('div', { class: 'dmx-ch' }, String(i + 1).padStart(2, '0')), h('div', { class: 'dmx-fwrap' }, fader, meter), out);
    const send = rafThrottle((v) => ctx.bus.publish(`dmx.fader.${i + 1}`, v));
    fader.addEventListener('input', (e) => send(e.detail.value));
    strips.push({ fader, meter, out, strip });
    bank.append(strip);
  }

  const boToggle = h('sc-toggle', { variant: 'red', title: t('blackoutTitle') }, t('blackout'));
  boToggle.addEventListener('change', (e) => ctx.actions.run(e.detail.checked ? 'dmx.blackoutOn' : 'dmx.blackoutOff'));
  const fullBtn = h('sc-toggle', { momentary: '', variant: 'green', title: t('fullTitle') }, t('full'));
  fullBtn.addEventListener('press', () => ctx.actions.run('dmx.full'));
  const clearBtn = h('sc-toggle', { momentary: '', title: t('clearTitle') }, t('clear'));
  clearBtn.addEventListener('press', () => ctx.actions.run('dmx.clear'));
  const gm = h('sc-fader', { label: t('gm'), format: 'pct', default: '1', value: '1', wheel: '' });
  const sendGm = rafThrottle((v) => ctx.bus.publish('dmx.master', v));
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

  // Plugin header toolbar: quick full/clear. Blackout lives only in the master column — one control for
  // one meaning, big and red, not duplicated in the header where a misclick finds it.
  ctx.header.addButton({ icon: '▲', label: t('full'), title: t('fullTitle'), onClick: () => ctx.actions.run('dmx.full') });
  ctx.header.addButton({ icon: '○', label: t('clear'), title: t('clearTitle'), onClick: () => ctx.actions.run('dmx.clear') });
  // The backend owns these actions (actions.dmx.*): every control calls the action and the backend executes it.
  // Blackout is read from the backend's state, not from a panel-local mirror that may be stale.

  const refreshOutput = () => {
    for (let i = 0; i < CH; i++) {
      const strip = strips[i];
      if (!strip) continue;
      const out = blackout ? 0 : Math.round(levels[i] * master * 255) / 255;
      strip.meter.value = out;
      strip.out.textContent = String(Math.round(out * 255)).padStart(3, '0');
      strip.strip.classList.toggle('hot', levels[i] > 0);
    }
  };

  const renderNodeLabel = () => {
    const where = target ? (target === 'simulated' ? t('simulated') : target) : '';
    nodeLabel.textContent = where ? `${t('node', { u: universe })} · ${where}` : t('node', { u: universe });
  };

  const applyState = (s) => {
    blackout = !!s.blackout;
    boToggle.checked = blackout;
    root.classList.toggle('blackout', blackout);
    master = Number(s.master ?? 1);
    gm.value = master;
    universe = Number(s.universe ?? 0);
    if (s.target) target = s.target;
    renderNodeLabel();
    for (let i = 0; i < CH; i++) {
      levels[i] = Number(s.levels?.[i] ?? 0);
      if (strips[i]) strips[i].fader.value = levels[i];
    }
    refreshOutput();
  };

  let refreshQueued = false;
  const scheduleRefresh = () => {
    if (refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      refreshOutput();
    });
  };

  ctx.bus.subscribe('dmx.state', (s) => {
    applyState(s);
    scheduleRefresh();
  });

  // The backend's status record says whether the driver runs.
  ctx.kv.watch('ext.dmx', (_key, value) => root.classList.toggle('offline', value?.status !== 'running'));
  ctx.bus.publish('dmx.state.get');

  const onStatus = ctx.bus.on('status', (s) => s === 'online' && ctx.bus.publish('dmx.state.get'));
  instances.set(container, { dispose: () => onStatus() });
}

export function unmount(container) {
  instances.get(container)?.dispose();
  instances.delete(container);
}
