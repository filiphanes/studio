/**
 * What plays an input (`"contributes": { "shell.inUse": … }`, docs/extensions.md "Undo"): the layers that have it, on air or next.
 * A multiview shows every input by itself, which is no use of one.
 */
import { isMultiview } from './multiview.js';

const plays = (value, id) => value?.type === 'input' && value.input === id;

export async function usedBy(key, kv) {
  const id = /^playout\/input\/([^/]+)$/.exec(key)?.[1];
  if (!id) return [];
  const [channels, ...layers] = await Promise.all(['channel/playout/*', 'playout/*/layer/*/producer', 'playout/*/layer/*/next', 'playout/*/layer/*/live'].map((p) => kv.fetchEntries(p)));
  return layers
    .flatMap((found) => [...found])
    .filter(([k, { value }]) => (plays(value, id) || plays(value?.producer, id) || plays(value?.next, id)) && !isMultiview(channels.get(`channel/playout/${k.split('/')[1]}`)?.value))
    .map(([k, { revision }]) => ({ key: k, revision }));
}
