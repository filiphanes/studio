/**
 * Presenter backend: the shared program-output logic of presentation extensions (lyrics, Bible, media channels,
 * the rundown playhead). Exposed to extension backends as `await ctx.createPresenter({...})`.
 *
 *   live record   KV `<id>.live`: the read-only output the backend derives from its parameters (output pages,
 *                 panels and OGraf source links read it); restored after a crash or restart
 *   blank         the parameter `<id>.blank` (boolean): any client writes it (BLANK button, a cue, a control
 *                 surface) and the presenter applies it to the live record; `blank: false` disables it
 *
 *   derive        optional (live) → fields merged into every live record: linkable values a consumer would
 *                 otherwise have to compute (`visible`, a joined `text`), so an OGraf source link is just a
 *                 KV key and a path (`lyrics.live#visible`, `bible.live#text`)
 *
 *   const p = await ctx.createPresenter({ id: 'lyrics', idle: { index: -1, text: '' }, derive, onUpdate: (live) => … });
 *   p.update({ index: 3, text: '…' })   change the live record (the backend's derivation)
 *   p.setBlank(true) · p.toggleBlank()  write the blank parameter (actions use these)
 *   p.clear()                           back to idle (and unblank)
 *   p.live                              the current record
 *
 * State is the interface: what other clients change are parameters (ctx.params), never commands; the presenter
 * only keeps the output record consistent with them.
 */
export async function createPresenter({ bus, params, warn = console.warn, id, idle = {}, onUpdate, derive, blank: hasBlank = true }) {
  const kvKey = `${id}.live`;
  const blankKey = `${id}.blank`;
  const restored = await Promise.resolve(bus.kv.get(kvKey)).catch(() => null);
  const withDerived = (rec) => (derive ? { ...rec, ...derive(rec) } : rec);
  const saved = (restored && 'value' in restored && 'revision' in restored ? restored.value : restored) ?? null;
  let live = withDerived({ ...idle, blank: false, ...(saved ?? {}) });
  const offs = [];
  // A record saved by an older version lacks the derived fields: complete it once.
  if (saved && derive && JSON.stringify(withDerived(saved)) !== JSON.stringify(saved)) {
    Promise.resolve(bus.kv.put(kvKey, live)).catch?.((err) => warn(`${kvKey}: ${err.message}`));
  }

  const p = {
    kvKey,
    blankKey: hasBlank ? blankKey : null,
    get live() {
      return live;
    },
    update(patch) {
      live = withDerived({ ...live, ...patch, updated: Date.now() });
      Promise.resolve(bus.kv.put(kvKey, live)).catch?.((err) => warn(`${kvKey}: ${err.message}`));
      onUpdate?.(live);
    },
    setBlank(value) {
      if (!hasBlank) return p.update({ blank: !!value });
      return params.set(blankKey, !!value);
    },
    toggleBlank() {
      return p.setBlank(!live.blank);
    },
    clear() {
      p.update({ ...idle, blank: false });
      if (hasBlank && params.get(blankKey)) params.set(blankKey, false).catch((err) => warn(`${blankKey}: ${err.message}`));
    },
    /** Kept for older backends: the presenter follows its parameters from creation. */
    start: () => p,
    stop() {
      for (const off of offs.splice(0)) off();
    },
  };

  if (hasBlank) {
    offs.push(
      params.on(blankKey, (value) => {
        const next = !!value;
        if (next !== !!live.blank) p.update({ blank: next });
      }),
    );
  }
  return p;
}
