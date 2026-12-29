/**
 * Playback: the GO bar of one cuelist (chosen in the header, remembered per panel) with its level fader, the grand
 * master and blackout.
 *
 * GO, BACK and OFF run the backend's commands (dmx.go/back/off; Space and ← while the panel has focus). With no
 * backend they take the cue by writing `dmx/cuelist/<id>/current`, so the local mirror still previews it, and a
 * banner says the output is not running. The level and the grand master are fast parameters (`latest`); BLACKOUT
 * writes `dmx/blackout` and stays instant (a panic control). The body shows the live cue (red bar) and the next
 * one (green bar); clicking a row takes that cue.
 *
 * The header menu holds the show files, which the DMX show files extension serves (dmx-files: save, load and its
 * @shows list): save the show, load a saved one and load the bundled demo show (a second click confirms; without dmx-files its
 * records are written here, so the mirror previews it).
 */
export const icon = 'play'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { followHeld } from '@studio/held';
import { useShow } from '../lib/store.js';
import { KINDS, cuesOf, fmtCue, list, recordKey } from '../lib/model.js';
import { currentOf, nextCueId, prevCueId } from '../lib/sequencer.js';
import { injectStyles, label, playback, pct, setOptions } from '../lib/ui.js';

const DEMO_URL = new URL('../demo.show.json', import.meta.url).href;

const CSS = `
.dmx-pb { display:flex; min-height:0; flex:1; }
.dmx-pb-main { flex:1; min-width:0; display:flex; flex-direction:column; }
.dmx-pb-faders { display:flex; gap:1px; border-left:1px solid var(--border); padding:4px 2px; }
.dmx-pb-fader { position:relative; display:flex; flex-direction:column; align-items:center; width:56px; }
.dmx-pb-fader sc-fader { flex:1; min-height:90px; }
.dmx-pb-fader .sc-held { top:auto; bottom:14px; } /* beside the foot of the fader: its value is at the top */
.dmx-pb-fader.bo sc-fader { --fader-color:var(--err); }
.dmx-pb-row .sc-row-t { font-size:15px; }
.dmx-pb-num { flex:none; width:4.5ch; font:700 13px var(--mono); color:var(--text-dim); text-align:right; }
.dmx-pb-fade { height:3px; background:var(--bg-deep); }
.dmx-pb-fade > i { display:block; height:100%; width:0; background:var(--tally); }
`;

export function mount(el, ctx) {
  const { h, Empty, Banner } = ctx.ui;
  const t = ctx.t;
  injectStyles(ctx);
  const show = useShow(ctx, { frames: true });
  const pb = playback(ctx, show);
  const model = show.model;

  let cuelist = ctx.state.get().cuelist ?? null;
  const target = () => (cuelist != null && model.rec.cuelist.has(cuelist) ? cuelist : (list(model, 'cuelist')[0]?.id ?? null));

  // ── header: context select · readout · spacer · back · GO · off · blackout · show files ──
  const picker = ctx.header.addSelect({
    title: t('playback.cuelist'),
    onChange: (v) => {
      cuelist = Number(v);
      ctx.state.set({ cuelist });
      show.goTarget = cuelist;
      render();
    },
  });
  const readout = ctx.header.addText('', { mono: true, title: t('playback.position') });
  ctx.header.addSpacer();
  const backBtn = ctx.header.addButton({ icon: 'chevronLeft', title: t('playback.back'), pin: true, onClick: () => target() != null && pb.back(target()) });
  const goBtn = ctx.header.addButton({ label: 'GO', title: t('playback.go'), variant: 'go', onClick: () => target() != null && pb.go(target()) });
  const offBtn = ctx.header.addButton({ icon: 'stop', title: t('playback.off'), pin: true, onClick: () => target() != null && pb.off(target()) });
  const boBtn = ctx.header.addButton({ label: t('playback.blackout'), title: t('playback.blackoutTitle'), variant: 'danger', onClick: () => pb.blackout(!model.live.blackout) });
  const showMenu = ctx.header.addMenu({ icon: 'folder', title: t('show.menu'), items: () => showItems() });
  // Space / ← reach the backend's dmx.go / dmx.back with this panel's cuelist.
  ctx.commands.context(() => (target() != null ? { cuelist: target() } : undefined));

  // ── body ──
  const banner = Banner({ level: 'warn', hidden: true }, t('common.outputDown'));
  const errText = h('span');
  const errBanner = Banner({ level: 'err', hidden: true }, errText);
  const liveRow = h('div', { class: 'sc-row is-live dmx-pb-row', tabindex: 0 });
  const nextRow = h('div', { class: 'sc-row is-next dmx-pb-row', tabindex: 0 });
  const fadeBar = h('i');
  const empty = h('div', { class: 'sc-scroll' });
  const rows = h('div', { class: 'sc-list' }, liveRow, h('div', { class: 'dmx-pb-fade' }, fadeBar), nextRow);
  const levelFader = h('sc-fader', { format: 'pct', label: t('playback.level'), default: '1' });
  const gmFader = h('sc-fader', { format: 'pct', label: t('playback.gm'), default: '1' });
  const held = followHeld(ctx);
  const levelHeld = held.badge(() => (target() != null ? [`dmx/cuelist/${target()}/level`] : []));
  const levelBox = h('div', { class: 'dmx-pb-fader' }, levelFader, levelHeld.el);
  const gmBox = h('div', { class: 'dmx-pb-fader' }, gmFader, held.badge(() => ['dmx/gm', 'dmx/blackout']).el);
  levelFader.addEventListener('input', (e) => target() != null && ctx.kv.write(`dmx/cuelist/${target()}/level`, e.detail.value, { latest: true }));
  gmFader.addEventListener('input', (e) => ctx.kv.write('dmx/gm', e.detail.value, { latest: true }));
  const takeRow = (row) => row.addEventListener('click', () => row.dataset.cue && target() != null && pb.take(target(), Number(row.dataset.cue)));
  takeRow(liveRow);
  takeRow(nextRow);
  for (const row of [liveRow, nextRow]) row.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), row.click()));
  el.append(h('div', { class: 'sc-view' }, h('style', {}, CSS), banner, errBanner, h('div', { class: 'dmx-pb' }, h('div', { class: 'dmx-pb-main' }, rows, empty), h('div', { class: 'dmx-pb-faders' }, levelBox, gmBox))));

  // ── show files ──
  let shows = [];
  let filesUp = false; // dmx-files answered the last @shows
  const refreshShows = async () => {
    try {
      const reply = await ctx.bus.request('dmx-files/@shows', null, { timeout: 4000 });
      const items = Array.isArray(reply) ? reply : (reply?.shows ?? []);
      // The bundled demo has its own item.
      shows = items.filter((s) => !s?.bundled).map((s) => (typeof s === 'string' ? s : s?.name)).filter(Boolean);
      filesUp = true;
    } catch {
      shows = [];
      filesUp = false;
    }
  };
  const runFiles = (cmd, arg) =>
    ctx.commands.request(`dmx-files.${cmd}`, arg, { timeout: 60000 }).then(
      () => true,
      (err) => (ctx.toast(err.message, 'error'), false),
    );
  async function saveShow() {
    const name = await ctx.ui.promptPopover(showMenu.el, { label: t('show.saveName'), value: shows[0] ?? 'show', okLabel: t('show.save'), cancelLabel: t('common.cancel') });
    if (!name?.trim()) return;
    if (!/^[A-Za-z0-9 _.-]{1,64}$/.test(name.trim())) return ctx.toast(t('show.badName'), 'warn');
    if (await runFiles('save', { name: name.trim() })) refreshShows();
  }
  async function loadDemo() {
    // With dmx-files up its load is the one implementation; without it the records are written here, so the
    // mirror can preview the demo offline.
    if (filesUp) return void runFiles('load', { name: 'demo' });
    try {
      const res = await fetch(DEMO_URL);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const records = (await res.json())?.records ?? {};
      const keep = new Set(Object.keys(records).map((k) => `dmx/${k}`));
      // Replace: the show's records that the demo does not carry go.
      for (const k of KINDS) for (const id of model.rec[k].keys()) if (!keep.has(recordKey(k, id))) ctx.kv.write(recordKey(k, id), undefined);
      for (const cl of model.cues.keys()) for (const c of cuesOf(model, cl)) if (!keep.has(`dmx/cue/${cl}/${c.id}`)) ctx.kv.write(`dmx/cue/${cl}/${c.id}`, undefined);
      for (const [k, v] of Object.entries(records)) ctx.kv.write(`dmx/${k}`, v);
      ctx.toast(t('show.demoLoaded', { n: Object.keys(records).length }), 'info');
    } catch (err) {
      ctx.toast(t('show.demoFailed', { error: err.message }), 'error');
    }
  }
  function showItems() {
    const down = !ctx.backend.online || !filesUp;
    return [
      { icon: 'download', label: t('show.saveShow'), disabled: down, onClick: saveShow },
      ...(shows.length ? shows.map((name) => ({ icon: 'folder', label: t('show.loadShow', { name }), confirm: true, disabled: down, onClick: () => runFiles('load', { name }) })) : [{ icon: 'folder', label: t('show.noShows'), disabled: true }]),
      '-',
      { icon: 'reset', label: t('show.loadDemo'), confirm: true, onClick: loadDemo },
    ];
  }

  const rowContent = (row, cue, fallback) => {
    row.dataset.cue = cue ? String(cue.id) : '';
    row.replaceChildren(
      h('span', { class: 'dmx-pb-num' }, cue ? fmtCue(cue.id) : ''),
      h('div', { class: 'sc-row-main' }, h('div', { class: 'sc-row-t' }, cue ? cue.name || t('cues.unnamed') : fallback), cue ? h('div', { class: 'sc-row-s' }, `${t('cues.fade')} ${cue.fadeSec ?? 0}s`) : null),
    );
  };

  function render() {
    const cls = list(model, 'cuelist');
    setOptions(picker, cls.map((c) => ({ value: String(c.id), label: label(model, 'cuelist', c.id) })));
    const cl = target();
    if (cl != null) picker.value = String(cl);
    const down = !ctx.backend.online;
    banner.hidden = !down;
    const ms = show.mirrorState;
    errBanner.hidden = !ms.error;
    errText.textContent = ms.error ? t('common.mirrorError', { error: ms.error }) : '';
    for (const b of [backBtn, goBtn, offBtn]) b.setDisabled(cl == null);
    boBtn.setActive(model.live.blackout);
    gmFader.value = model.live.gm;
    gmBox.classList.toggle('bo', model.live.blackout);
    if (cl == null) {
      rows.hidden = true;
      empty.replaceChildren(Empty(t('playback.none'), t('playback.noneHint')));
      readout.set('');
      levelBox.hidden = true;
      return;
    }
    rows.hidden = false;
    empty.replaceChildren();
    levelBox.hidden = false;
    levelFader.value = model.live.level.get(cl) ?? 1;
    levelHeld.update();
    const cues = cuesOf(model, cl);
    const cur = currentOf(model, cl);
    const next = nextCueId(model, cl);
    const curCue = cues.find((c) => c.id === cur) ?? null;
    const nextCue = next != null ? cues.find((c) => c.id === next) : null;
    rowContent(liveRow, curCue, t('playback.off'));
    rowContent(nextRow, nextCue, t('playback.end'));
    liveRow.classList.toggle('is-off', !curCue);
    const idx = curCue ? cues.indexOf(curCue) + 1 : 0;
    readout.set(cues.length ? `${idx || '—'}/${cues.length}` : '');
    goBtn.setTitle(ctx.commands.titleFor(nextCue ? t('playback.goTo', { cue: fmtCue(nextCue.id), name: nextCue.name || '' }) : t('playback.go'), 'dmx.go'));
    const prev = prevCueId(model, cl);
    backBtn.setTitle(ctx.commands.titleFor(prev != null ? t('playback.backTo', { cue: fmtCue(prev) }) : t('playback.back'), 'dmx.back'));
    boBtn.setTitle(`${t('playback.blackoutTitle')} · ${t('playback.gm')} ${pct(model.live.gm)}`);
  }

  // The fade bar: how far the live cue's crossfade is (the backend's startedAt on the hub clock).
  show.onFrame(() => {
    const cl = target();
    const live = cl != null ? model.live.clLive.get(cl) : null;
    const cue = cl != null ? cuesOf(model, cl).find((c) => c.id === currentOf(model, cl)) : null;
    let p = cue ? 1 : 0;
    if (live?.startedAt && cue) {
      const total = ((cue.delaySec ?? 0) + (cue.fadeSec ?? 0)) * 1000;
      p = total > 0 ? Math.min(1, Math.max(0, (ctx.bus.now() - live.startedAt) / total)) : 1;
    }
    fadeBar.style.width = `${(p * 100).toFixed(1)}%`;
  });
  show.on(render);
  ctx.backend.onChange(() => {
    render();
    refreshShows();
  });
  ctx.commands.onChange(render);
  refreshShows();
  render();
}
