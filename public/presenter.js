/**
 * Presenter kit: shared pieces for presentation extensions (lyrics, Bible, …)
 * that put one "live" record on screen. Import-mapped as `@studio/presenter`,
 * import-mapped as `@studio/presenter` and passed to panels as `ctx.presenter`.
 * Standalone output pages import it as `/presenter.js`.
 *
 *  Output stage   createStageCore()  crossfade between records, shrink-to-fit, full/lower modes
 *                 outputPage()       a complete OBS/vMix browser-source page in one call
 *  Panels         transport()        ◀ ▶ BLANK ⌫ toolbar buttons (they run the `<id>.*` backend commands)
 *                 bindCommands()     panel-only convenience commands (focus an input, toggle a view)
 *                 onAirBadge()       { cls, text } for an ON AIR / BLANK / OUTPUT CLEAR badge
 *
 * Convention: the backend derives the read-only record KV `<id>.live` from the extension's parameters
 * (KV keys any client writes, e.g. `lyrics.index`; see the backend's ctx.params and ctx.createPresenter);
 * relative changes (next/prev/blank/clear) are backend commands. Output pages are declared in the
 * manifest's "outputs" and viewed in the shell's Web panel.
 */
import { BusClient } from './bus-client.js';

export const VERSION = '1.0.0';

// ───────────────────────── output stage ─────────────────────────

export function injectCss(id, css) {
  if (document.getElementById(id)) return;
  const style = document.createElement('style');
  style.id = id;
  style.textContent = css;
  document.head.append(style);
}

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
    inner,
    update(live) {
      last = live;
      const key = o.keyOf(live);
      if (key === shown) return;
      const wasEmpty = !shown;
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
    setMode(mode) {
      el.classList.toggle('full', mode === 'full');
      el.classList.toggle('lower', mode !== 'full');
      fit();
    },
    destroy() {
      clearTimeout(timer);
      ro.disconnect();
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
  bus.kv.watch(kvKey, (_key, live) => stage.update(live));
  bus.connect();
  return { stage, bus };
}

// ───────────────────────── panel helpers ─────────────────────────

/** 'idle' | 'blank' | 'live' for a live record. */
export const liveState = (live, isIdle) => (!live || isIdle(live) ? 'idle' : live.blank ? 'blank' : 'live');

/** ◀ ▶ BLANK ⌫ in the pane header. Titles: common.prevTitle/nextTitle/blankTitle (extensions may override).
 *  BLANK is instant on purpose — it is the panic control (hide the output NOW); ⌫ CLEAR is held, and a
 *  divider keeps the two apart so a slip toward NEXT cannot land on either. */
export function transport(ctx, id) {
  const { t } = ctx;
  const run = (command) => ctx.commands.run(`${id}.${command}`);
  ctx.header.addButton({ icon: 'chevronLeft', title: t('common.prevTitle'), onClick: () => run('prev') });
  ctx.header.addButton({ icon: 'play', label: t('common.next'), title: t('common.nextTitle'), onClick: () => run('next') });
  ctx.header.addSeparator();
  const blank = ctx.header.addButton({ icon: 'stop', label: t('common.blank'), title: t('common.blankTitle'), variant: 'danger', onClick: () => run('blank') });
  ctx.header.addButton({ icon: 'trash', title: t('common.clear'), hold: true, onClick: () => run('clear') });
  return { setBlank: (v) => blank.setActive(!!v) };
}

/**
 * Panel-only convenience commands attached while a panel is mounted, e.g. `bible.search` (focus an input).
 * Show-affecting commands are backend commands: running one is a request on `command.<ext>.<id>` that the
 * extension backend serves, so it works from any station and with no panel open.
 */
export function bindCommands(ctx, extra = {}) {
  for (const [command, fn] of Object.entries(extra)) ctx.commands.handle(command, fn);
}

/** Badge text/class for the live record: OUTPUT CLEAR · BLANK · <label> / ON AIR · <label>. */
export function onAirBadge(ctx, live, { isIdle, describe }) {
  const st = liveState(live, isIdle);
  return { cls: st, text: st === 'idle' ? ctx.t('common.outputClear') : `${ctx.t(st === 'blank' ? 'common.blanked' : 'common.onAir')} · ${describe(live)}` };
}
