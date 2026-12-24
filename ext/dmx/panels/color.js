/**
 * Color: the studio's color picker (public/color-picker.js) for the red, green and blue channels of the selected
 * fixtures (`dmx/programmer/<fixture>/<sub>/<channelType>`, fast parameters). Channel types are matched by name
 * (lib/render.js colorRule), so any patched RGB fixture works. Beside the palette there are the common stage colors, and
 * the color presets of the show (presets with RGB values) recall like the Presets panel does.
 */
export const icon = 'circle'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { colorPicker } from '@studio/color-picker';
import { useShow } from '../lib/store.js';
import { get, list, progKey } from '../lib/model.js';
import { recallPreset } from '../lib/command.js';
import { colorRule } from '../lib/render.js';
import { selectionText } from '../lib/selection.js';
import { ctNames, presetThumb } from '../lib/thumbs.js';
import { createTiles } from '../lib/objects.js';
import { commandApi, dmxSelection, injectStyles } from '../lib/ui.js';

const CSS = `
.dmx-col { --swatch:34px; }
.dmx-col .sf-cpick { gap:1px; }
.dmx-col .sf-cpick-sv { height:180px; }
.dmx-col .sf-cpick-hue { height:22px; }
.dmx-col :is(.sf-cpick-sv, .sf-cpick-hue):focus-visible { outline-offset:-1px; }
.dmx-col .sf-cpick-h { margin:0; padding:7px 8px 5px; }
.dmx-col-presets { --sc-tile-min:64px; }
`;

// data color: red, green, blue, white, amber, lavender, cold, warm, cyan, magenta, yellow, pink
const STAGE = ['#ff0000', '#00ff00', '#0000ff', '#ffffff', '#ffb000', '#c13bff', '#dce8ff', '#ffe0b3', '#00ffff', '#ff00ff', '#ffff00', '#ff6fa5']; // data color

export function mount(el, ctx) {
  const { h } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx);
  const model = show.model;
  const sel = dmxSelection(ctx, show);
  const api = commandApi(ctx, show, sel);

  // ── header: the parts, when only some are selected ──
  const partsText = ctx.header.addText('', { title: t('color.parts') });

  /** The color slots of the selected fixtures: [{ fixture, sub, ct, c: 'r'|'g'|'b' }]. */
  const slots = () => {
    const names = ctNames(model);
    const out = [];
    for (const id of sel.fixtures()) {
      if (!model.rec.fixture.has(id)) continue;
      for (const ch of sel.channels(id)) {
        const c = colorRule(names[ch.channelType])?.primary;
        if (c) out.push({ fixture: id, sub: ch.subId ?? 0, ct: ch.channelType, c });
      }
    }
    return out;
  };

  const picker = colorPicker({
    value: STAGE[0],
    t,
    colors: { label: t('color.stage'), list: STAGE },
    onInput: (_hex, rgb) => api.program(slots().map((s) => [progKey(s.fixture, s.sub, s.ct), rgb[s.c] / 255])),
  });
  ctx.addDisposer(picker.dispose);
  const presetTiles = createTiles(ctx, {
    className: 'dmx-col-presets',
    onClick: (it) => recallPreset(api, it.id), // with no fixture it fits, it does nothing
  });
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), h('div', { class: 'sc-scroll' }, h('div', { class: 'dmx-col' }, picker.el), presetTiles.el)));

  // ── color presets of the show ──
  let presetKey = '';
  const renderPresets = () => {
    const names = ctNames(model);
    const color = list(model, 'preset').filter((p) => (p.values ?? []).some((v) => colorRule(names[v.channelType])?.primary));
    const key = JSON.stringify(color.map((p) => [p.id, p.name, p.values]));
    if (key === presetKey) return;
    presetKey = key;
    presetTiles.set(color.map((p) => ({ id: p.id, label: p.name || String(p.id), thumb: presetThumb(model, p), title: t('presets.title', { n: (p.values ?? []).length }) })));
  };

  /** The primary fixture's programmed color, when another selection or the show arrives. */
  const syncFromProgrammer = () => {
    const all = slots();
    const rgb = {};
    for (const x of all) if (x.fixture === all[0].fixture) rgb[x.c] ??= model.live.programmer.get(`${x.fixture}/${x.sub}/${x.ct}`);
    const [r, g, b] = [rgb.r, rgb.g, rgb.b].map((v) => (v ?? 0) * 255);
    if (Object.values(rgb).some((v) => v != null)) picker.set({ r, g, b });
  };

  const render = () => {
    partsText.set(Object.keys(sel.parts()).length ? selectionText(sel.fixtures(), sel.parts()) : '');
    renderPresets();
  };
  show.on(render);
  sel.on(() => {
    render();
    syncFromProgrammer();
  });
  render();
  show.ready.then(syncFromProgrammer);
}
