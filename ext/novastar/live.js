/**
 * What an operator of the LED screen does in the show, in the header of its panel: brightness, black and freeze, presets and
 * the test pictures, behind a button each that says how it is. What is shown is what the cards and the processor say, not what was pressed.
 */
import { schemaFor } from '@studio/schemas';
import { CARD_TESTS, PRESETS, PROCESSOR_TESTS } from './models.js';

const CSS = `
/* As wide at 5% as at 100%: what stands after it stays where it is. */
.nv-live-dimmer .tb-label { min-width:5ch; text-align:center; font-variant-numeric:tabular-nums; }
/* Under its button (its implicit anchor), as the volume of the Player. */
.nv-live-level { position:fixed; inset:auto; position-area:bottom; margin:2px 4px; padding:8px 5px; border:1px solid var(--border-strong); border-radius:0; background:var(--panel); box-shadow:0 6px 18px rgba(0,0,0,.45); }
.nv-live-level input { display:block; width:max(18px, var(--target)); height:140px; margin:0; writing-mode:vertical-lr; direction:rtl; accent-color:var(--accent); }
.picker.nv-live-tests { min-width:0; padding:4px; }
.nv-live-tests > div { display:grid; grid-template-columns:repeat(3, minmax(100px, 1fr)); gap:1px; }
.nv-live-tests .sc-btn { height:max(28px, var(--target)); justify-content:flex-start; gap:6px; }
.nv-live-tests [hidden] { display:none; }
.nv-live-tests i { width:14px; height:14px; flex:none; border:1px solid var(--border-strong); }
`;
/** Pictures as they look: these are colors of light, not of the interface. */
const LINES = '#fff'; // data color
const SWATCH = {
  red: 'red', green: 'lime', blue: 'blue', white: LINES, gray: 'linear-gradient(90deg, black, white)',
  horizontal: `repeating-linear-gradient(0deg, ${LINES} 0 1px, transparent 1px 4px)`,
  vertical: `repeating-linear-gradient(90deg, ${LINES} 0 1px, transparent 1px 4px)`,
  diagonal: `repeating-linear-gradient(45deg, ${LINES} 0 1px, transparent 1px 4px)`,
  aging: 'linear-gradient(90deg, red 33%, lime 33% 66%, blue 66%)',
  grid: `repeating-linear-gradient(0deg, ${LINES} 0 1px, transparent 1px 6px), repeating-linear-gradient(90deg, ${LINES} 0 1px, transparent 1px 6px)`,
  crosshatch: `repeating-linear-gradient(45deg, ${LINES} 0 1px, transparent 1px 5px), repeating-linear-gradient(-45deg, ${LINES} 0 1px, transparent 1px 5px)`,
  chess: `repeating-conic-gradient(${LINES} 0 25%, transparent 0 50%) 0 0 / 6px 6px`,
};

/** Puts the controls into the header for a processor that `followProcessor` returned; `draw()` shows how it is. */
export function liveControls(ctx, processor) {
  const { h } = ctx.ui;
  const { t } = ctx;
  ctx.ui.injectCss('novastar-live', CSS);

  const level = h('input', { type: 'range', min: 0, max: 100, step: 1, title: t('schemas.brightness'), 'aria-label': t('schemas.brightness'), 'aria-orientation': 'vertical' });
  const dimmer = ctx.header.addButton({ icon: 'exposure', label: '—', title: t('schemas.brightness'), onClick: () => (dimmer.el.focus(), show()) });
  dimmer.el.classList.add('nv-live-dimmer');
  const slider = h('div', { class: 'nv-live-level', popover: 'manual' }, level);
  dimmer.el.after(slider);
  level.addEventListener('input', () => {
    dimmer.setLabel(`${level.value}%`);
    processor.set('brightness', Number(level.value), { latest: true });
  });
  // Open while the pointer or the focus is on the button or the slider, with a moment to get from one to the other.
  const isOpen = () => slider.matches(':popover-open');
  let closing = 0;
  const show = () => {
    clearTimeout(closing);
    if (!level.disabled && !isOpen()) slider.showPopover({ source: dimmer.el });
  };
  const hide = (ms) => {
    clearTimeout(closing);
    closing = setTimeout(() => {
      const held = [slider, dimmer.el].some((one) => one.matches(':hover') || one.contains(document.activeElement));
      if (isOpen() && !held) slider.hidePopover();
    }, ms);
  };
  for (const one of [dimmer.el, slider]) {
    one.addEventListener('pointerenter', show);
    one.addEventListener('pointerleave', () => hide(200));
    one.addEventListener('focusin', show);
    one.addEventListener('focusout', () => hide(0));
  }
  slider.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    dimmer.el.focus();
    slider.hidePopover();
  });
  ctx.addDisposer(() => {
    clearTimeout(closing);
    slider.remove();
  });

  const displayModes = schemaFor('novastar/x/display')?.schema?.enum ?? [];
  const display = ctx.header.addMenu({
    icon: 'screen',
    label: t('schemas.display.normal'),
    title: t('schemas.display'),
    items: () => displayModes.map((mode) => ({ label: t(`schemas.display.${mode}`), active: processor.get('display') === mode, onClick: () => processor.set('display', mode) })),
  });

  const presets = ctx.header.addMenu({
    icon: 'layout',
    label: t('live.preset'),
    title: t('commands.preset.description'),
    items: () => Array.from({ length: PRESETS }, (_, i) => ({ icon: 'layout', label: `${t('live.preset')} ${i + 1}`, title: t('preset.title', { n: i + 1 }), confirm: true, onClick: () => processor.run('preset', { n: i + 1 }) })),
  });

  return function draw() {
    const { usable, status } = processor;
    const known = (name) => usable && processor.get(name) !== undefined;
    level.disabled = !known('brightness');
    dimmer.setDisabled(level.disabled);
    if (!level.matches(':active')) {
      const now = processor.get('brightness');
      level.value = now ?? 0;
      dimmer.setLabel(now === undefined ? '—' : `${now}%`);
    }
    // Black or frozen is lit: nobody is to look for the reason.
    const mode = processor.get('display') ?? 'normal';
    display.setLabel(t(`schemas.display.${mode}`));
    display.setActive(mode !== 'normal');
    display.setDisabled(!known('display'));
    presets.el.hidden = !status.vx;
    presets.setDisabled(!usable);
  };
}

/** The test pictures, behind a button in the header; the same way. */
export function testPictures(ctx, processor) {
  const { h, Btn } = ctx.ui;
  const { t } = ctx;
  // The pictures stay open while somebody goes through them; the button says which one is on.
  const tests = [...Object.keys(CARD_TESTS).filter((name) => name !== 'off'), ...Object.keys(PROCESSOR_TESTS)].map((name) => {
    const swatch = h('i');
    swatch.style.background = SWATCH[name];
    return { name, button: Btn({ title: t(`schemas.test.${name}`), 'data-test': name, onClick: () => processor.set('test', processor.get('test') === name ? 'off' : name) }, swatch, t(`schemas.test.${name}`)) };
  });
  const testMenu = ctx.header.addButton({ icon: 'tiles', label: t('live.test'), title: t('schemas.test') });
  const pictures = ctx.header.add(h('div', { class: 'picker nv-live-tests', popover: 'auto' }, h('div', { role: 'group', 'aria-label': t('schemas.test') }, tests.map(({ button }) => button))));
  testMenu.el.popoverTargetElement = pictures;
  pictures.addEventListener('beforetoggle', (e) => e.newState === 'open' && requestAnimationFrame(() => ctx.ui.placePicker(testMenu.el, pictures)));

  return function draw() {
    const { usable, status } = processor;
    const known = usable && processor.get('test') !== undefined;
    const test = processor.get('test') ?? 'off';
    testMenu.setActive(test !== 'off');
    testMenu.setLabel(test === 'off' ? t('live.test') : t(`schemas.test.${test}`));
    testMenu.setDisabled(!known);
    for (const { name, button } of tests) {
      button.hidden = name in PROCESSOR_TESTS && !status.vx;
      button.disabled = !known || (name in CARD_TESTS && !status.cards);
      button.classList.toggle('is-active', test === name);
      button.setAttribute('aria-pressed', String(test === name));
    }
  };
}
