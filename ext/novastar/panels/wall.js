/**
 * The LED screen as it hangs: its cabinets are arranged and wired here, sent to the processor and saved in it, and their receiving cards are
 * programmed; the header has what is used in the show (live.js). What is drawn is the edited arrangement, or the processor's while nobody edited one. No arrangement goes to the screen before **Send**.
 *
 * Two ways to use the picture: to arrange (press or draw a box to select, drag to move) and to wire (press cabinets in the order the
 * cable goes, and they join the chosen port; or draw a box to select some and wire them in a pattern, all of them when none is selected).
 */
import { INPUT, PORT_PIXELS, alignPicture, autoWire, bounds, cabinetLabel, chains, grid, isWired, loads, move, placePicture, portKey, problems, sameLayout, screenSize, senderOf, snap, unwire, wire, wirePattern, wiredOf, without } from '../layout.js';
import { liveControls, testPictures } from '../live.js';
import { HOT } from '../models.js';
import { followProcessor, portColor, processorPanel } from '../ui.js';

export const icon = 'grid';
export const role = 'configure';

const CSS = `
.nv-w-bar { flex:none; display:flex; flex-wrap:wrap; align-items:center; gap:4px 10px; min-height:max(36px, var(--target)); padding:3px 6px; border-bottom:1px solid var(--border); font-size:11px; color:var(--text-dim); }
.nv-w-bar[hidden] { display:none; }
.nv-w-bar.tool { background:var(--panel-2); }
.nv-w-bar :is(input, select, .sc-btn) { height:max(28px, var(--target)); }
.nv-w-bar input { width:68px; }
.nv-w-bar select { min-width:140px; }
.nv-w-bar label { display:flex; align-items:center; gap:4px; }
.nv-w-bar div { display:flex; gap:1px; }
.nv-w-bar .icons .sc-btn { width:max(28px, var(--target)); padding:0; }
.nv-w-bar .icons > .sc-btn > svg { width:22px; height:22px; fill:none; stroke:currentColor; stroke-width:1.5; stroke-linejoin:round; stroke-linecap:round; }
.nv-w-bar .icons > .sc-btn > svg :is(circle, .fill) { fill:currentColor; stroke:none; }
.nv-w-busy { width:12px; height:12px; box-sizing:border-box; border-width:2px; border-color:color-mix(in srgb, currentColor 30%, transparent); border-top-color:currentColor; }
.nv-w-ports { gap:1px; }
.nv-w-ports .sc-btn { gap:6px; }
.nv-w-ports i { width:10px; height:10px; flex:none; }
.nv-w-ports .over { color:var(--warn); }
.nv-w-wall { flex:1; min-height:80px; position:relative; background:var(--bg-deep); }
.nv-w-wall svg { position:absolute; inset:0; width:100%; height:100%; display:block; touch-action:none; -webkit-user-select:none; user-select:none; }
.nv-w-wall svg:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.nv-w-wall svg.wiring { cursor:crosshair; }
.nv-w-wall :is(rect, polyline, circle) { vector-effect:non-scaling-stroke; }
.nv-w-wall .cab { stroke:var(--bg-deep); stroke-width:1px; }
.nv-w-wall .cab.free { fill:var(--header-2); stroke:var(--border-strong); stroke-dasharray:3 3; }
.nv-w-wall .screen { fill:var(--bg); stroke:var(--border-strong); stroke-width:1px; pointer-events:none; }
.nv-w-wall .layer { fill:none; stroke:var(--text); stroke-width:1.5px; stroke-dasharray:6 4; pointer-events:none; }
.nv-w-wall polyline.on { stroke-opacity:1; stroke-width:3px; }
.nv-w-wall .mark { fill:none; pointer-events:none; }
.nv-w-wall .mark.bad { stroke:var(--warn); stroke-width:2px; }
.nv-w-wall .mark.gone { stroke:var(--err); stroke-width:3px; }
.nv-w-wall .mark.sel { stroke:var(--accent); stroke-width:3px; }
.nv-w-wall text { fill:#fff; font-family:var(--sans); font-weight:600; text-anchor:middle; dominant-baseline:central; pointer-events:none; }
.nv-w-wall text.warn { fill:var(--warn); }
.nv-w-wall svg.stats :is(polyline, circle) { display:none; }
.nv-w-wall polyline { fill:none; stroke:#fff; stroke-opacity:.55; stroke-width:1.5px; pointer-events:none; }
.nv-w-wall circle { fill:#fff; pointer-events:none; }
.nv-w-wall .box { fill:color-mix(in srgb, var(--accent) 15%, transparent); stroke:var(--accent); pointer-events:none; }
.nv-w-foot { border-top:1px solid var(--border); border-bottom:0; }
.nv-w-foot .nv-w-problem { color:var(--warn); }
`;
const DRAG_PX = 4;
const SNAP_PX = 10;
/** The ways to wire everything at once, as a cable goes: from each corner, along rows or columns, there and back or always the same way. */
const PATTERNS = [true, false].map((snake) => ['rows', 'columns'].flatMap((along) => ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'].map((corner) => ({ corner, along, snake }))));

export const mount = (el, ctx) => processorPanel(el, ctx, open);

function open(el, ctx, id) {
  const { h, Btn } = ctx.ui;
  const { t } = ctx;
  ctx.ui.injectCss('novastar-wall', CSS);
  const processor = followProcessor(ctx, id, () => {
    if (!drag) draft = null; // what was written is there now, or something newer
    draw();
  });
  const svg = (tag, attrs = {}, ...children) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    node.append(...children);
    return node;
  };

  let draft = null; // cabinets being dragged, or written and not back yet
  let picked = new Set(); // indexes
  let port = { sender: 1, port: 1 }; // the one that wiring goes to
  let drag = null;
  let tool = ''; // the one whose bar is open: wire, add, layer or program
  const wiring = () => tool === 'wire';
  const device = () => processor.get('device')?.cabinets ?? [];
  const cabinets = () => draft ?? processor.get('layout')?.cabinets ?? device();
  const edited = () => !!processor.get('layout') && !sameLayout(wiredOf(cabinets()), device());
  /** Where the processor puts its picture; undefined for one that does not say. */
  const layer = () => processor.get('layer');
  /** How far cabinets can go. A size that somebody gave counts only while the processor does not say what it puts out. */
  const screen = () => screenSize({ ...(!layer() && processor.get('layout')), cabinets: cabinets() });
  const chosen = () => `${port.sender}/${port.port}`;
  const ports = () => processor.status.ports ?? 4;

  /** Writes the arrangement: one step of undo for each change somebody made. */
  function commit(next) {
    draft = next;
    draw();
    processor.set('layout', { ...processor.get('layout'), cabinets: next }).then((reply) => reply === null && ((draft = null), draw()));
  }
  function pick(indexes) {
    picked = new Set(indexes);
    draw();
  }

  // ── header ──

  // The show first; then the setup in the order it is done; then what checks it, and what is seldom needed.
  const drawLive = liveControls(ctx, processor);
  ctx.header.addSpacer();
  const addTool = ctx.header.addToggle({ icon: 'plus', label: t('wall.add'), title: t('wall.add.title'), onChange: () => openTool('add') });
  const wireTool = ctx.header.addToggle({ icon: 'link', label: t('wall.wire'), title: t('wall.wire.title'), onChange: () => openTool('wire') });
  const labels = ctx.header.addToggle({ icon: 'labels', label: t('schemas.labels'), title: t('schemas.labels.description'), onChange: (on) => processor.set('labels', on) });
  const send = ctx.header.addButton({ icon: 'send', label: t('commands.send'), title: t('commands.send.description'), confirm: true, onClick: () => processor.run('send').then((reply) => done('wall.sent', reply)) });
  const layerTool = ctx.header.addToggle({ icon: 'frame', label: t('wall.layer'), title: t('wall.layer.title'), onChange: () => openTool('layer') });
  const save = ctx.header.addButton({
    icon: 'download',
    label: t('wall.save'),
    title: t('wall.save.title'),
    confirm: true,
    onClick: async () => {
      if (edited() && !(await processor.run('send'))) return;
      done('wall.saved', await processor.run('save'));
    },
  });
  ctx.header.addSpacer();
  const drawTests = testPictures(ctx, processor);
  const stats = ctx.header.addToggle({ icon: 'pulse', label: t('wall.stats'), title: t('wall.stats.title'), onChange: (on) => (on && processor.usable && device().length ? checkCards() : draw()) });
  const checkCards = () => processor.run('check').then(draw);
  /** The check of the cards is seen in its button, in the place of the icon, and the tooltip says how far it is. */
  let checking = false;
  function drawCheck() {
    const job = processor.busy?.what === 'check' ? processor.busy : null;
    stats.setTitle(job ? t('state.job', { what: t('commands.check'), done: job.done, total: job.total }) : t('wall.stats.title'));
    if (checking === !!job) return;
    checking = !!job;
    stats.el.setAttribute('aria-busy', String(checking));
    if (checking) stats.el.querySelector('.tb-ico').replaceChildren(h('span', { class: 'spinner nv-w-busy' }));
    else stats.setIcon('pulse');
  }
  const program = ctx.header.addToggle({ icon: 'settings', label: t('wall.program'), title: t('commands.configure.description'), onChange: () => openTool('program') });

  /** Says that it is done, and which cards were not there for it. */
  function done(key, reply) {
    if (!reply) return;
    const { missing = [] } = reply;
    const cards = missing.slice(0, 8).join(', ') + (missing.length > 8 ? ', …' : '');
    ctx.toast(missing.length ? `${t(key)} ${t('wall.missing', { n: missing.length, cards })}` : t(key), missing.length ? 'warn' : undefined);
  }
  ctx.header.addMenu({
    icon: 'more',
    title: t('wall.more'),
    items: () => [
      { icon: 'reset', label: t('wall.discard'), title: t('wall.discard.title'), disabled: !edited(), confirm: true, onClick: () => commit(device()) },
      { icon: 'refresh', label: t('commands.read'), title: t('commands.read.description'), disabled: !processor.usable, onClick: () => processor.run('read') },
      '-',
      { icon: 'upload', label: t('wall.open'), title: t('wall.open.title'), onClick: () => openFile('.scr', openArrangement) },
      { icon: 'copy', label: t('commands.backup'), title: t('commands.backup.description'), disabled: !processor.usable || !device().length, onClick: () => processor.run('backup').then((reply) => reply?.url && download(reply)) },
    ],
  });

  const download = ({ url, file }) => h('a', { href: url, download: file.split('/').pop() }).click();
  function openFile(accept, then) {
    const input = h('input', { type: 'file', accept });
    input.addEventListener('change', () => input.files[0] && then(input.files[0]));
    input.click();
  }
  async function openArrangement(file) {
    try {
      await ctx.files.upload(file, 'arrangements');
      commit((await ctx.bus.request('novastar/@arrangement', { file: `arrangements/${file.name}` })).cabinets);
    } catch (err) {
      ctx.toast(err.message, 'error');
    }
  }

  // ── the bar of the open tool, over the picture ──

  const formBox = h('form', { class: 'nv-w-bar tool nv-w-form', hidden: true });
  let submit = null;
  formBox.addEventListener('submit', (e) => {
    e.preventDefault();
    submit?.();
  });
  const number = (value, min, max) => h('input', { class: 'sc-input', type: 'number', value, min, max, required: true });
  const labelled = (key, control) => h('label', {}, t(key), control);
  const go = (key) => h('button', { class: 'sc-btn sc-btn-primary', type: 'submit' }, t(key));
  /** Opens the bar of a tool in place of another one's; the open one is closed. */
  function openTool(name) {
    tool = tool === name ? '' : name;
    for (const [one, toggle] of Object.entries({ wire: wireTool, add: addTool, layer: layerTool, program })) toggle.value = one === tool;
    submit = null;
    formBox.replaceChildren();
    FORMS[tool]?.();
    formBox.hidden = !FORMS[tool];
    draw();
    formBox.querySelector('input, select')?.focus();
  }
  const FORMS = {
    add() {
      const last = cabinets().at(-1);
      const [cols, rows, width, height] = [number(4, 1, 200), number(3, 1, 200), number(last?.width ?? 128, 1, 4096), number(last?.height ?? 128, 1, 4096)];
      formBox.append(labelled('wall.columns', cols), labelled('wall.rows', rows), labelled('wall.width', width), labelled('wall.height', height), go('wall.add'));
      submit = () => {
        const now = cabinets();
        const box = bounds(now);
        const more = grid({ cols: +cols.value, rows: +rows.value, width: +width.value, height: +height.value, x: box.x + box.width, y: box.y });
        openTool('add');
        picked = new Set(more.map((_, i) => now.length + i));
        commit([...now, ...more]);
      };
    },
    program() {
      const files = h('select', { class: 'sc-select', required: true, 'aria-label': t('schemas.command.file') });
      const fill = (chosen) =>
        ctx.bus.request('novastar/@files', {}).then(
          ({ items }) => {
            files.replaceChildren(...items.map(({ value }) => h('option', { value, selected: value === chosen }, value)));
            drawForm();
          },
          (err) => ctx.toast(err.message, 'error'),
        );
      fill();
      const upload = Btn({
        icon: 'upload',
        title: t('wall.program.file'),
        onClick: () => openFile('.rcfgx', (file) => ctx.files.upload(file, 'cabinets').then(() => fill(file.name), (err) => ctx.toast(err.message, 'error'))),
      });
      const cards = () => [...picked].map((i) => cabinets()[i]).filter((c) => c && isWired(c));
      const run = async (all) => {
        if (!files.value) return;
        if (all) return processor.run('configure', { file: files.value, all: true }).then((reply) => reply && ctx.toast(t('wall.programmed')));
        for (const { sender = 1, port, card } of cards()) if (!(await processor.run('configure', { file: files.value, sender, port, card }))) return;
        ctx.toast(t('wall.programmed'));
      };
      formBox.append(
        labelled('schemas.command.file', files),
        h('div', { class: 'icons' }, upload),
        h('div', {}, Btn({ label: t('wall.program.selected'), title: t('wall.program.selected.title'), 'data-program': 'selected', confirm: true, onClick: () => cards().length && run(false) }),
        Btn({ label: t('wall.program.all'), title: t('wall.program.all.title'), 'data-program': 'all', confirm: true, onClick: () => run(true) })),
        h('div', { class: 'icons' }, Btn({
          icon: 'copy',
          title: t('wall.program.copy'),
          'data-program': 'copy',
          onClick: async (e) => {
            const [from] = cards();
            const file = from && (await ctx.ui.promptPopover(e.currentTarget, { label: t('schemas.command.file'), value: `${name()} ${cabinetLabel(from).replaceAll('·', '-')}` }));
            if (file?.trim() && (await processor.run('copyCard', { sender: senderOf(from), port: from.port, card: from.card, file: file.trim() }))) fill(`${file.trim()}.rcfgx`);
          },
        })),
      );
      drawForm();
    },
  };
  const name = () => processor.status.model ?? 'LED';
  /** A button of the form for cabinet files works when it has what it needs: a file, one card to copy, or some to program. */
  function drawForm() {
    const file = !!formBox.querySelector('select')?.value;
    const ready = { all: file, selected: file && picked.size > 0, copy: picked.size === 1 };
    for (const button of formBox.querySelectorAll('[data-program]')) button.disabled = !processor.usable || !ready[button.dataset.program];
  }

  // ── wiring everything at once ──

  /** The pattern on a wall of 3 × 3, drawn by what does the wiring. */
  function patternIcon(pattern) {
    const [cable] = chains(autoWire(grid({ cols: 3, rows: 3, width: 8, height: 8 }), pattern)).values();
    const [{ x, y }] = cable;
    return svg('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, svg('polyline', { points: cable.map((c) => `${c.x + 4},${c.y + 4}`).join(' ') }), svg('circle', { cx: x + 4, cy: y + 4, r: 2.8 }));
  }
  const most = number(null, 1, 255);
  most.placeholder = '4';
  const patternButtons = PATTERNS.map((some) =>
    some.map((pattern) => {
      const { corner, along, snake } = pattern;
      const title = t(`wall.pattern.${snake ? 'snake' : 'straight'}.${along}`, { corner: t(`wall.corner.${corner}`) });
      return Btn({ title, 'aria-label': title, 'data-pattern': `${corner}-${along}-${snake ? 'snake' : 'straight'}`, onClick: () => commit(picked.size ? wirePattern(cabinets(), [...picked], pattern, port.port, port.sender) : autoWire(cabinets(), { ...pattern, ports: most.checkValidity() && +most.value ? +most.value : ports() })) }, patternIcon(pattern));
    }),
  );
  const unwireAll = Btn({ icon: 'unlink', 'data-pattern': 'none', onClick: () => commit(unwire(cabinets(), picked.size ? [...picked] : cabinets().map((_, i) => i))) });
  most.required = false;
  const patterns = h('div', { class: 'nv-w-bar tool', role: 'group', 'aria-label': t('wall.patterns'), hidden: true }, ...patternButtons.map((some) => h('div', { class: 'icons' }, some)), labelled('wall.ports', most), h('div', { class: 'icons' }, unwireAll));
  function drawPatterns(all) {
    patterns.hidden = !wiring();
    most.placeholder = String(ports());
    for (const button of patternButtons.flat()) button.disabled = !all.length;
    most.disabled = picked.size > 0; // those go to the chosen port
    unwireAll.disabled = !all.some((c, i) => isWired(c) && (!picked.size || picked.has(i)));
    unwireAll.title = t(picked.size ? 'wall.unwire' : 'wall.unwireAll');
    unwireAll.setAttribute('aria-label', unwireAll.title);
  }

  // ── where the processor puts its picture ──

  /** The cabinets as they are drawn: that is what the picture is fitted to, sent or not. */
  const area = () => bounds(cabinets());
  const input = () => processor.get('layout')?.screen ?? INPUT;
  const setLayer = (next) => processor.set('layer', next);
  const layerFields = ['x', 'y', 'width', 'height'].map((name) => {
    const [min, max] = name.length > 1 ? [2, 16384] : [-32768, 32767];
    const input = h('input', { class: 'sc-input', type: 'number', min, max, required: true, 'data-layer': name });
    input.addEventListener('change', () => input.checkValidity() && setLayer({ ...layer(), [name]: Math.round(+input.value) }));
    input.addEventListener('blur', () => draw());
    return { name, input };
  });
  const places = ['fit', 'fill', 'stretch', 'same'].map((how) => Btn({ label: t(`wall.layer.${how}`), title: t(`wall.layer.${how}.title`), 'data-layer': how, onClick: () => setLayer(placePicture(how, area(), input())) }));
  const inputFields = ['width', 'height'].map((name) => {
    const node = h('input', { class: 'sc-input', type: 'number', min: 1, max: 65535, required: true, 'data-input': name, 'aria-label': `${t('wall.input')}: ${t(`wall.${name}`)}` });
    node.addEventListener('change', () => node.checkValidity() && processor.set('layout', { cabinets: cabinets(), screen: { ...input(), [name]: Math.round(+node.value) } }));
    node.addEventListener('blur', () => draw());
    return { name, node };
  });
  const aligns = ['top', 'middle', 'bottom'].flatMap((row, v) =>
    ['left', 'center', 'right'].map((col, c) => {
      const title = t(`wall.align.${row}.${col}`);
      const icon = svg('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, svg('rect', { x: 3, y: 3, width: 18, height: 18 }), svg('rect', { class: 'fill', x: 5 + c * 4, y: 5 + v * 4, width: 6, height: 6 }));
      return Btn({ title, 'aria-label': title, 'data-layer': `${row}-${col}`, onClick: () => setLayer(alignPicture(layer(), area(), c / 2, v / 2)) }, icon);
    }),
  );
  const layerBar = h('div', { class: 'nv-w-bar tool', role: 'group', 'aria-label': t('schemas.layer'), hidden: true }, ...layerFields.map(({ name, input }) => labelled(`wall.${name}`, input)), h('div', {}, places), h('div', { class: 'icons' }, aligns), h('label', { title: t('wall.input.title') }, t('wall.input'), inputFields[0].node, '×', inputFields[1].node));
  function drawLayer() {
    const now = layer();
    layerTool.setDisabled(!now && tool !== 'layer');
    layerBar.hidden = tool !== 'layer' || !now;
    for (const { name, input } of layerFields) {
      input.disabled = !processor.usable;
      if (now && document.activeElement !== input) input.value = now[name];
    }
    for (const button of [...places, ...aligns]) button.disabled = !processor.usable || !cabinets().length;
    for (const { name, node } of inputFields) if (document.activeElement !== node) node.value = input()[name];
  }

  // ── the picture ──

  const portBar = h('div', { class: 'nv-w-bar nv-w-ports', role: 'radiogroup', 'aria-label': t('wall.ports') });
  const picture = svg('svg', { tabindex: 0, role: 'application', 'aria-label': t('panels.wall'), preserveAspectRatio: 'xMidYMid meet' });
  const foot = h('div', { class: 'nv-w-bar nv-w-foot' });
  el.append(h('div', { class: 'sc-view' }, processor.el, formBox, patterns, layerBar, portBar, h('div', { class: 'nv-w-wall' }, picture), foot));

  /** What the last check found of a card, as the lines in its cabinet; bit errors only when it has some. */
  function statsOf(card) {
    if (!card) return [];
    if (!card.ok) return [{ text: t('wall.offline'), warn: true }];
    return [
      card.temperature !== undefined && { text: `${card.temperature} °C`, warn: card.temperature >= HOT },
      card.voltage !== undefined && { text: `${card.voltage} V` },
      card.bitErrors > 0 && { text: t('wall.errors', { n: card.bitErrors }), warn: true },
    ].filter(Boolean);
  }

  let frame = { x: 0, y: 0, width: 1, height: 1 };
  function draw() {
    const all = cabinets();
    for (const i of picked) if (i >= all.length) picked.delete(i);
    const output = layer();
    const size = screen();
    const behind = output ?? { x: 0, y: 0, ...size };
    const wrong = problems(all, { ports: processor.status.ports, screen: size });
    const sendable = processor.usable && !problems(wiredOf(all), { ports: processor.status.ports }).length;
    const bad = new Set(all.length ? wrong.flatMap((p) => p.cabinets) : []);
    const checked = new Map((processor.get('cards')?.list ?? []).map((c) => [cabinetLabel(c), c]));
    const gone = new Set([...checked].filter(([, c]) => !c.ok).map(([label]) => label));

    if (!drag) {
      const box = bounds([...all, behind]);
      const pad = Math.max(box.width, box.height) * 0.02;
      frame = { x: box.x - pad, y: box.y - pad, width: box.width + 2 * pad, height: box.height + 2 * pad };
      picture.setAttribute('viewBox', `${frame.x} ${frame.y} ${frame.width} ${frame.height}`);
    }
    picture.classList.toggle('wiring', wiring());
    picture.classList.toggle('stats', stats.value);
    const rect = (c, attrs) => svg('rect', { x: c.x, y: c.y, width: c.width, height: c.height, ...attrs });
    const nodes = all.map((c, i) => {
      const label = cabinetLabel(c);
      const node = rect(c, { class: `cab${isWired(c) ? '' : ' free'}`, 'data-i': i });
      if (isWired(c)) node.style.fill = portColor(c.port, (portKey(c) === chosen() ? 46 : 28) - (stats.value ? 14 : 0));
      node.append(svg('title', {}, [label, ...statsOf(checked.get(label)).map(({ text }) => text), checked.get(label)?.model, `${c.width} × ${c.height}`, `${c.x}, ${c.y}`].filter(Boolean).join('  ·  ')));
      return node;
    });
    for (const [key, chain] of chains(all)) {
      const middle = (c) => [c.x + c.width / 2, c.y + c.height * 0.78];
      nodes.push(svg('polyline', { class: key === chosen() ? 'on' : '', points: chain.map((c) => middle(c).join(',')).join(' ') }));
      const [x, y] = middle(chain[0]);
      nodes.push(svg('circle', { cx: x, cy: y, r: Math.min(chain[0].width, chain[0].height) * 0.07 }));
    }
    for (const c of all) {
      const label = cabinetLabel(c);
      if (!label) continue;
      const write = (text, y, high, cls = '') => nodes.push(svg('text', { class: cls, x: c.x + c.width / 2, y: c.y + c.height * y, 'font-size': Math.min(c.height * high, (c.width * 1.3) / Math.max(3, text.length)) }, text));
      if (!stats.value) write(label, 0.4, 0.34);
      else {
        write(label, 0.18, 0.24);
        statsOf(checked.get(label)).forEach(({ text, warn }, i) => write(text, 0.43 + i * 0.22, 0.19, `stat${warn ? ' warn' : ''}`));
      }
    }
    const mark = (test, kind) => all.forEach((c, i) => test(c, i) && nodes.push(rect(c, { class: `mark ${kind}` })));
    mark((_, i) => bad.has(i), 'bad');
    mark((c) => gone.has(cabinetLabel(c)), 'gone');
    mark((_, i) => picked.has(i), 'sel');
    if (output) nodes.push(rect(output, { class: 'layer' })); // its edge is seen over the cabinets too
    if (drag?.kind === 'box' && drag.moved) nodes.push(rect(boxOf(drag), { class: 'box' }));
    picture.replaceChildren(rect(behind, { class: 'screen' }), ...nodes);

    drawPorts(all);
    drawLive();
    drawCheck();
    drawTests();
    program.setDisabled(!processor.usable && tool !== 'program');
    drawPatterns(all);
    drawLayer();
    if (!foot.contains(document.activeElement) || document.activeElement.tagName !== 'INPUT') drawFoot(all, wrong);
    drawForm();
    labels.value = processor.get('labels') === true;
    labels.setDisabled(!processor.usable);
    send.setDisabled(!sendable);
    send.setActive(sendable && edited());
    save.setDisabled(edited() ? !sendable : !processor.usable || !device().length);
    save.setActive(processor.usable && processor.status.unsaved === true && !edited());
  }

  let barDrawn = '';
  function drawPorts(all) {
    const list = loads(all);
    const have = new Set(list.map((one) => one.key));
    for (let n = 1; n <= ports(); n++) if (!have.has(`1/${n}`)) list.push({ key: `1/${n}`, sender: 1, port: n, cards: 0, load: 0 });
    list.sort((a, b) => a.sender - b.sender || a.port - b.port);
    const next = JSON.stringify([list, chosen()]);
    if (next === barDrawn) return;
    barDrawn = next;
    portBar.replaceChildren(
      ...list.map((one) => {
        const dot = h('i');
        dot.style.background = portColor(one.port, 50);
        return Btn(
          {
            title: t('wall.port.title', { port: one.port, cards: one.cards, percent: Math.round(one.load * 100), pixels: PORT_PIXELS.toLocaleString() }),
            active: one.key === chosen(),
            role: 'radio',
            'aria-checked': String(one.key === chosen()),
            'data-port': one.key,
            // While arranging, a port shows its cabinets; while wiring, it is where the cable goes.
            onClick: () => {
              port = { sender: one.sender, port: one.port };
              if (wiring()) draw();
              else pick(cabinets().flatMap((c, i) => (portKey(c) === one.key ? [i] : [])));
            },
          },
          dot,
          `${one.sender > 1 ? `${one.sender}·` : ''}${one.port}`,
          one.cards ? h('span', { class: one.load > 1 ? 'over' : '' }, `${one.cards} · ${Math.round(one.load * 100)} %`) : null,
        );
      }),
    );
  }

  const field = (key, value, min, apply) => {
    const input = h('input', { class: 'sc-input', type: 'number', value, min, max: 65535, 'aria-label': t(key) });
    input.addEventListener('change', () => input.value !== '' && input.checkValidity() && apply(Math.round(+input.value)));
    input.addEventListener('blur', () => requestAnimationFrame(draw));
    return h('label', {}, t(key), input);
  };
  /** With the stats: how many cards the last check found and when, and a button for another. */
  function lastCheck() {
    const cards = stats.value && processor.get('cards');
    if (!cards) return [];
    const said = t('cards.summary', { there: cards.list.filter((c) => c.ok).length, all: cards.list.length, time: new Date(cards.at).toLocaleTimeString() });
    return [Btn({ icon: 'refresh', title: t('commands.check.description'), 'aria-label': t('cards.check'), disabled: !processor.usable, onClick: checkCards }), h('span', {}, said)];
  }
  const resizeScreen = (name) => (value) => processor.set('layout', { cabinets: cabinets(), screen: { ...screen(), [name]: value } });
  function drawFoot(all, wrong) {
    const box = bounds(all);
    const some = [...picked].map((i) => all[i]);
    if (!some.length) {
      const [first] = all.length ? wrong : [];
      foot.replaceChildren(
        ...(layer()
          ? [h('span', {}, t('wall.output', layer()))]
          : [h('span', {}, t('wall.screen')), field('wall.width', screen().width, 1, resizeScreen('width')), field('wall.height', screen().height, 1, resizeScreen('height'))]),
        h('span', {}, all.length ? t('wall.size', { width: box.width, height: box.height, n: all.length }) : t('wall.empty')),
        ...(first ? [Btn({ class: 'nv-w-problem', icon: 'warning', title: t('wall.problem.title'), onClick: () => pick(first.cabinets) }), h('span', { class: 'nv-w-problem' }, t(`problem.${first.code}`, { ...first }))] : []),
        ...lastCheck(),
        ...(edited() ? [h('span', {}, t('wall.unsent'))] : []),
      );
      return;
    }
    const indexes = [...picked];
    const around = bounds(some);
    const same = (field) => (some.every((c) => c[field] === some[0][field]) ? some[0][field] : '');
    const resize = (name) => (value) => commit(cabinets().map((c, i) => (picked.has(i) ? { ...c, [name]: value } : c)));
    const [one] = some;
    foot.replaceChildren(
      h('b', {}, some.length === 1 ? cabinetLabel(one) || t('wall.unwired') : t('wall.picked', { n: some.length })),
      field('wall.x', around.x, 0, (x) => commit(move(cabinets(), indexes, x - bounds(indexes.map((i) => cabinets()[i])).x, 0, screen()))),
      field('wall.y', around.y, 0, (y) => commit(move(cabinets(), indexes, 0, y - bounds(indexes.map((i) => cabinets()[i])).y, screen()))),
      field('wall.width', same('width'), 1, resize('width')),
      field('wall.height', same('height'), 1, resize('height')),
      ...(some.length === 1 && isWired(one) ? [Btn({ icon: 'crosshair', label: t('commands.identify'), title: t('commands.identify.description'), disabled: !processor.usable, onClick: () => processor.run('identify', { sender: senderOf(one), port: one.port, card: one.card }) })] : []),
      ...(some.some(isWired) ? [Btn({ icon: 'unlink', label: t('wall.unwire'), onClick: () => commit(unwire(cabinets(), [...picked])) })] : []),
      Btn({ icon: 'trash', label: t('wall.remove'), onClick: remove }),
      ...lastCheck(),
    );
  }
  function remove() {
    const next = without(cabinets(), [...picked]);
    picked = new Set();
    commit(next);
  }

  // ── pointer and keys ──

  const at = (e) => {
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(picture.getScreenCTM().inverse());
    return [p.x, p.y];
  };
  const perPixel = () => 1 / picture.getScreenCTM().a;
  const boxOf = ({ from, to }) => ({ x: Math.min(from[0], to[0]), y: Math.min(from[1], to[1]), width: Math.abs(from[0] - to[0]), height: Math.abs(from[1] - to[1]) });
  const over = ([x, y], list = cabinets()) => list.findLastIndex((c) => x >= c.x && x < c.x + c.width && y >= c.y && y < c.y + c.height);

  picture.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || drag || (e.ctrlKey && navigator.platform.startsWith('Mac'))) return;
    picture.focus({ focusVisible: false });
    picture.setPointerCapture(e.pointerId);
    const from = at(e);
    const i = over(from);
    const adds = e.shiftKey || e.metaKey || e.ctrlKey;
    drag = { from, to: from, x: e.clientX, y: e.clientY, moved: false, base: cabinets(), was: [...picked] };
    if (wiring()) Object.assign(drag, { kind: 'box', keep: adds ? [...picked] : [], i, adds });
    else if (i < 0) Object.assign(drag, { kind: 'box', keep: adds ? [...picked] : [] });
    else {
      Object.assign(drag, { kind: 'move', i, held: picked.has(i), adds });
      if (adds) picked = new Set(drag.held ? drag.was.filter((one) => one !== i) : [...picked, i]);
      else if (!drag.held) picked = new Set([i]);
    }
    draw();
  });
  picture.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const now = at(e);
    drag.to = now;
    drag.moved ||= Math.hypot(e.clientX - drag.x, e.clientY - drag.y) >= DRAG_PX;
    if (!drag.moved) return;
    else if (drag.kind === 'box') {
      const box = boxOf(drag);
      picked = new Set([...drag.keep, ...drag.base.flatMap((c, i) => (c.x < box.x + box.width && box.x < c.x + c.width && c.y < box.y + box.height && box.y < c.y + c.height ? [i] : []))]);
    } else if (picked.size) {
      const [dx, dy] = [now[0] - drag.from[0], now[1] - drag.from[1]];
      draft = move(drag.base, [...picked], ...(e.altKey ? [Math.round(dx), Math.round(dy)] : snap(drag.base, [...picked], dx, dy, SNAP_PX * perPixel(), layer() ? null : screen())), screen());
    }
    draw();
  });
  picture.addEventListener('pointerup', () => {
    const d = drag;
    if (!d) return;
    drag = null;
    if (d.kind === 'box' && !d.moved) {
      picked = new Set(d.keep);
      // While wiring, a press puts one cabinet at the end of the cable; with Shift it is selected, or not any more.
      if (d.i >= 0 && !d.adds) draft = wire(d.base, [d.i], port.port, port.sender);
      else if (d.i >= 0 && !picked.delete(d.i)) picked.add(d.i);
    }
    if (d.kind === 'move' && !d.moved && d.held && !d.adds) picked = new Set([d.i]);
    if (draft && !sameLayout(draft, d.base)) commit(draft);
    else {
      draft = null;
      draw();
    }
  });
  const cancel = () => {
    if (!drag) return false;
    picked = new Set(drag.was);
    drag = null;
    draft = null;
    draw();
    return true;
  };
  picture.addEventListener('pointercancel', cancel);

  picture.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    const done = () => (e.preventDefault(), e.stopPropagation());
    if (e.key === 'Escape' && (drag || picked.size)) {
      done();
      if (!cancel()) pick([]);
    } else if (drag) return;
    else if (step && picked.size) {
      done();
      const by = e.shiftKey ? 10 : 1;
      commit(move(cabinets(), [...picked], step[0] * by, step[1] * by, screen()));
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && picked.size) {
      done();
      remove();
    } else if (e.key.toLowerCase() === 'a' && (e.metaKey || e.ctrlKey)) {
      done();
      pick(cabinets().map((_, i) => i));
    }
  });
  draw();
}
