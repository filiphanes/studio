/**
 * Presenter backend: shared program-output logic for presentation extensions.
 * Exposed to extension backends as `await ctx.createPresenter({...})`.
 *
 *   live record   KV `<id>.live`, restored after a crash or restart; blank/clear built in
 *   commands      `<id>.cmd.<action>` with a native payload → your handlers, e.g. lyrics.cmd.next (no
 *                 payload), lyrics.cmd.go 3, lyrics.cmd.blank true. A non-object payload reaches the
 *                 handler as { value }.
 *                 Failures are logged and published on `<id>.error` as the message string.
 *   targets       Generic bus delivery: KV `config.<id>.targets` = [{ subject, value }] (persisted);
 *                 on every change the presenter publishes `fields(live)[value]` to `subject`, and
 *                 "$visible" publishes true/false. OGraf no longer uses this — its source links live
 *                 on the source and the OGraf backend applies presenter live values itself — but the
 *                 option remains for other consumers.
 *
 *   const p = await ctx.createPresenter({
 *     id: 'lyrics', name: 'Lyrics', idle: { path: null, index: -1, text: '' },
 *     commands: { next, prev, go },                  // (data) => …
 *     onUpdate: (live) => …,
 *   });
 *   p.start();   p.update({ index: 3, text: '…' });   p.live
 */
export async function createPresenter({ bus, warn = console.warn, id, idle = {}, commands = {}, onUpdate, fields = () => ({}), visible = (l) => !l.blank }) {
  const kvKey = `${id}.live`;
  const restored = await Promise.resolve(bus.kv.get(kvKey)).catch(() => null);
  let live = { ...idle, blank: false, ...((restored && 'value' in restored && 'revision' in restored ? restored.value : restored) ?? {}) };
  const unsubs = [];

  const p = {
    kvKey,
    get live() {
      return live;
    },
    update(patch) {
      live = { ...live, ...patch, updated: Date.now() };
      Promise.resolve(bus.kv.put(kvKey, live)).catch?.(() => {});
      pushTargets();
      onUpdate?.(live);
    },
    blank(value) {
      p.update({ blank: value ?? !live.blank });
    },
    clear() {
      p.update({ ...idle, blank: false });
    },
    async run(action, data = {}) {
      const fn = actions[action];
      if (!fn) throw new Error(`unknown action "${action}"`);
      return fn(data);
    },
    start() {
      unsubs.push(
        bus.subscribe(`${id}.cmd.*`, (d, subject) => exec(subject.slice(id.length + 5), d && typeof d === 'object' && !Array.isArray(d) ? d : { value: d })),
        bus.kv.watch?.(`config.${id}.targets`, (_k, v) => {
          targets = Array.isArray(v) ? v.filter((t) => typeof t?.subject === 'string' && typeof t?.value === 'string') : [];
          sent.clear();
          pushTargets();
        }) ?? (() => {}),
      );
      return p;
    },
    stop() {
      for (const off of unsubs.splice(0)) off();
    },
  };
  const actions = { blank: (d) => p.blank(d.value ?? undefined), clear: () => p.clear(), ...commands };

  // ── targets: push live values to subjects other extensions listen on ──
  let targets = [];
  const sent = new Map(); // subject → last JSON sent (only changes are published)
  function pushTargets() {
    if (!targets.length) return;
    const on = !!visible(live);
    const f = fields(live) ?? {};
    const hasVisibility = targets.some((t) => t.value === '$visible');
    for (const t of targets) {
      let v;
      if (t.value === '$visible') v = on;
      else if (!(t.value in f)) continue;
      else if (!on && hasVisibility) continue; // keep the last text while the graphic animates out
      else v = on ? (f[t.value] ?? '') : '';
      const json = JSON.stringify(v);
      if (sent.get(t.subject) === json) continue;
      sent.set(t.subject, json);
      try {
        bus.publish(t.subject, v);
      } catch (err) {
        warn(`${id} target ${t.subject}: ${err.message}`);
      }
    }
  }
  const exec = async (action, data) => {
    try {
      await p.run(action, data);
    } catch (err) {
      warn(`${id}.cmd.${action}: ${err.message}`);
      bus.publish(`${id}.error`, err.message);
    }
  };

  return p;
}
