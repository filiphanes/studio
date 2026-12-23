/**
 * The layers made here: `audio/<desk>/layer/<id>` { name, order, strips: ['ch/1', …], to }, the same on every station. A layer is of one desk
 * and goes with it. `to` is what the faders are the sends to ('bus/3'); without it they are the strips' own. One that feeds a bus is
 * somebody's monitor mix, and the Mix panel shows it and nothing else.
 */
import { deskKey, ofDesk, parseStrip } from './model.js';

const keyOf = (desk, id) => deskKey(desk, `layer/${id}`);

/** `onLayers(layers)` once they are read, also when there are none, and whenever they change; in order: { desk, id, layer: true, label, order, strips, to }. Without `desk` those of all. */
export function followLayers(ctx, onLayers, desk = '*') {
  let read = false;
  const update = ctx.ui.rafThrottle(() => {
    if (!read) return;
    onLayers(
      ctx.kv
        .entries(keyOf(desk, '*'))
        .map(({ key, value }) => {
          const [of, param] = ofDesk(key);
          return { desk: of, id: param.slice('layer/'.length), layer: true, label: value.name, order: value.order ?? 0, strips: (value.strips ?? []).map(parseStrip).filter(Boolean), to: parseStrip(value.to) };
        })
        .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label)),
    );
  });
  ctx.kv.watch(keyOf(desk, '*'), update).ready.then(() => {
    read = true;
    update();
  });
}

export const storeLayer = (ctx, { desk, id, label, order, strips, to }) => ctx.kv.write(keyOf(desk, id), { name: label, order, strips: strips.map((s) => s.join('/')), ...(to && { to: to.join('/') }) });
export const deleteLayer = (ctx, { desk, id }) => ctx.kv.write(keyOf(desk, id), undefined);

/** Only a bus: the main mix, a matrix or an effect is nobody's own. */
export const isMonitor = (layer) => layer.to?.[0] === 'bus';
