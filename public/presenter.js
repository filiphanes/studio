/**
 * Presenter kit: shared pieces for presentation extensions (lyrics, Bible, …)
 * that put one "live" record on screen. Import-mapped as `@studio/presenter` and passed to panels as
 * `ctx.presenter`; standalone output pages import it as `/presenter.js`.
 *
 *  Output stage   createStageCore()  crossfade between records, shrink-to-fit, full/lower modes
 *                 outputPage()       a complete OBS/vMix browser-source page in one call
 *  Panels         transport()        ◀ ▶ BLANK ⌫ toolbar buttons (they run the `<id>.*` backend commands)
 *
 * Convention: the backend derives the read-only record KV `<id>.live` from the extension's parameters
 * (KV keys only the backend writes and any client sets, e.g. `lyrics/index`; see the backend's ctx.params and ctx.createPresenter);
 * relative changes (next/prev/blank/clear) are backend commands. Output pages are declared in the
 * manifest's "outputs" and viewed in the shell's Web panel.
 */
import { BusClient } from './bus-client.js';
import { injectCss } from './ui-kit.js';

// ───────────────────────── output stage ─────────────────────────

/** Lower `prop` (a CSS scale factor) on `target` in steps until isOver() is false. */
export function shrinkToFit(target, isOver, { prop = '--fit', min = 0.3, step = 0.05 } = {}) {
  target.style.setProperty(prop, '1');
  for (let f = 1; f > min && isOver(); f -= step) target.style.setProperty(prop, f.toFixed(2));
}

/**
 * Crossfading stage. The core owns one inner element; the extension renders into it.
 * @param {HTMLElement} el
 * @param {{ stageClass:string, innerClass:string, css:string, cssId:string, mode?:'full'|'lower',
 *           background?:'black'|'transparent', keyOf(live):string, render(inner, live):void,
 *           fit?(inner, el):void, fadeMs?:number }} o   keyOf() returns '' when nothing is visible
 */
export function createStageCore(el, o) {
  injectCss(o.cssId, o.css);
  el.classList.add(o.stageClass, o.mode === 'full' ? 'full' : 'lower');
  if (o.background === 'transparent') el.classList.add('transparent');
  const inner = document.createElement('div');
  inner.className = `${o.innerClass} fade`;
  el.append(inner);
  let shown = '';
  let last = null;
  let timer = null;
  const fit = () => o.fit?.(inner, el);
  const ro = new ResizeObserver(fit);
  ro.observe(el);
  const api = {
    update(live) {
      last = live;
      const key = o.keyOf(live);
      if (key === shown) return;
      const wasEmpty = !inner.hasChildNodes(); // a record right after an empty one still waits for the old text to fade
      shown = key;
      clearTimeout(timer);
      inner.classList.add('fade');
      timer = setTimeout(
        () => {
          inner.replaceChildren();
          if (key) o.render(inner, live);
          fit();
          if (key) inner.classList.remove('fade');
        },
        wasEmpty ? 0 : (o.fadeMs ?? 230),
      );
    },
    /** Re-render the current record (after an option change). */
    refresh() {
      shown = '\u0000';
      api.update(last);
    },
  };
  return api;
}

/**
 * A complete browser-source page: call from a module script in output.html.
 * Query: ?mode=full|lower  ?bg=transparent  ?font=…  ?accent=…  plus any stage option (?numbers=0).
 */
export function outputPage({ kvKey, createStage, defaultMode = 'full', fontVar = '--stage-font', accentVar = '--stage-accent' }) {
  const q = new URLSearchParams(location.search);
  const background = q.get('bg') === 'transparent' ? 'transparent' : 'black';
  injectCss('presenter-page', `html,body{margin:0;height:100%;overflow:hidden;background:${background === 'transparent' ? 'transparent' : '#000'}}#stage{position:fixed;inset:0}`);
  if (q.get('font')) document.documentElement.style.setProperty(fontVar, q.get('font'));
  if (q.get('accent')) document.documentElement.style.setProperty(accentVar, q.get('accent'));
  const el = document.getElementById('stage') ?? document.body.appendChild(Object.assign(document.createElement('div'), { id: 'stage' }));
  const stage = createStage(el, { mode: q.get('mode') ?? defaultMode, background, numbers: q.get('numbers') !== '0' });
  const bus = new BusClient();
  bus.kv.watch(kvKey, (_key, live) => live && stage.update(live)); // a missing record never empties the screen: only blank and clear do
  bus.connect();
}

// ───────────────────────── panel helpers ─────────────────────────

/** ‹ NEXT › BLANK ■ in the pane header, the same in every presenter (Lyrics, Bible). Titles:
 *  common.prevTitle/nextTitle/blankTitle (extensions may override), each with its live shortcut (titleFor;
 *  follows keymap overrides). NEXT is the promoted step (`go`); it shares the chevron family with PREV.
 *  BLANK is instant on purpose — it is the panic control (hide the output NOW); ■ CLEAR takes the record off and
 *  is held. Commands: `<id>.prev|next|blank|clear`. */
export function transport(ctx, id) {
  const { t } = ctx;
  const run = (command) => ctx.commands.run(`${id}.${command}`);
  const prev = ctx.header.addButton({ icon: 'chevronLeft', title: t('common.prevTitle'), pin: true, onClick: () => run('prev') });
  const next = ctx.header.addButton({ icon: 'chevronRight', label: t('common.next'), title: t('common.nextTitle'), variant: 'go', onClick: () => run('next') });
  const blank = ctx.header.addButton({ icon: 'eye', label: t('common.blank'), title: t('common.blankTitle'), variant: 'danger', onClick: () => run('blank') });
  const clear = ctx.header.addButton({ icon: 'stop', title: t('common.clear'), confirm: true, pin: true, onClick: () => run('clear') });
  const syncTitles = () => {
    prev.setTitle(ctx.commands.titleFor(t('common.prevTitle'), `${id}.prev`));
    next.setTitle(ctx.commands.titleFor(t('common.nextTitle'), `${id}.next`));
    blank.setTitle(ctx.commands.titleFor(t('common.blankTitle'), `${id}.blank`));
    clear.setTitle(ctx.commands.titleFor(t('common.clear'), `${id}.clear`));
  };
  syncTitles();
  ctx.commands.onChange(syncTitles); // released with the panel's ctx
  // The eye shows what BLANK does: open while the output shows, crossed out while it is blanked.
  return {
    setBlank: (v) => {
      blank.setActive(!!v);
      blank.setIcon(v ? 'eyeOff' : 'eye');
    },
  };
}
