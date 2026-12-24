/**
 * The picture of a channel or an input for another extension: the contribution `dmx.picture` (ext/dmx, the Pixels panel,
 * draws its areas over it). A nested view that shows the WHEP preview of what it is told to and says what there is:
 *
 *   mount(el, ctx, { follow, onSources, onAspect })
 *     follow(fn)          fn(source) with what to show, now and whenever it changes: `<channel>`, `input/<input>` or null
 *     onSources(list)     [{ value, label }]: the channels, then the inputs
 *     onAspect(ratio)     width / height of the picture as it comes
 */
import { byOrderThenName } from '@studio/util';
import { createPreview } from './preview.js';

export function mount(el, ctx, { follow, onSources, onAspect }) {
  const preview = createPreview(ctx);
  preview.stage.tabIndex = -1; // the host's overlay has the focus
  el.append(preview.stage);
  preview.video.addEventListener('resize', () => {
    const { videoWidth: w, videoHeight: h } = preview.video;
    if (w && h) onAspect(w / h);
  });
  follow(preview.setTarget);

  const lists = [
    ['channel/playout/', '', new Map()],
    ['playout/input/', 'input/', new Map()],
  ];
  const tell = ctx.ui.debounce(() => onSources(lists.flatMap(([, address, records]) => [...records.values()].sort(byOrderThenName).map((r) => ({ value: address + r.id, label: r.name || r.id })))), 0);
  for (const [prefix, , records] of lists) {
    ctx.kv.watch(`${prefix}*`, (key, value) => {
      const id = key.slice(prefix.length);
      if (value) records.set(id, { ...value, id });
      else records.delete(id);
      tell();
    });
  }
}
