/**
 * Recorder panel: the switch of the always-on journal (`recorder/journal`), and what it is writing.
 */
export const icon = 'record'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';

export function mount(el, ctx) {
  const { t } = ctx;
  let disposed = false;
  const toggle = ctx.header.addToggle({
    icon: 'database',
    label: t('journal.title'),
    title: t('journal.on'),
    value: true,
    onChange: async (on) => {
      try {
        await ctx.kv.put('recorder/journal', on);
      } catch (err) {
        if (disposed) return;
        ctx.toast?.(err.message, 'error');
        toggle.value = !on; // refused: the switch shows what is true
      }
    },
  });
  el.classList.add('sc-view');
  const off = ctx.kv.watch('recorder/journalState', (_key, journal) => {
    if (!journal) return;
    const { recording, file, count, error } = journal;
    const text = !recording ? t('journal.off') : error ? t('journal.error', { error }) : file ? t('journal.onFile', { n: count, file }) : t('journal.on');
    toggle.value = recording;
    toggle.setIcon(recording && error ? 'warning' : 'database');
    toggle.setTitle(text);
    el.replaceChildren(ctx.ui.Empty(text));
  });
  return () => {
    disposed = true;
    off?.();
  };
}
