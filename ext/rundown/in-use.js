/**
 * Which cues use a record of any extension (`"contributes": { "shell.inUse": … }`, docs/extensions.md "Undo"): those that write to
 * it or below it (`playout/input/cam/…`; for a channel `media/foyer/…`), and those that send its owner a value which names it
 * by its kind: `{ "type": "input", "input": "cam" }`, `{ "cuelist": 3 }`.
 */
import { addressOfAction } from './cues.js';

const names = (value, kind, id) =>
  value !== null && typeof value === 'object' && Object.entries(value).some(([field, v]) => (field === kind && typeof v !== 'object' && String(v) === id) || names(v, kind, id));

export async function usedBy(key, kv) {
  const parts = key.split('/');
  if (parts.length !== 3) return [];
  const [kind, id] = [parts[0] === 'channel' ? 'channel' : parts[1], parts[2]];
  const ext = kind === 'channel' ? parts[1] : parts[0];
  const base = kind === 'channel' ? `${ext}/${id}` : key;
  const uses = (action) => {
    const at = addressOfAction(action);
    return typeof at === 'string' && (at === base || at.startsWith(`${base}/`) || (at.startsWith(`${ext}/`) && names(action.value, kind, id)));
  };
  return [...(await kv.fetchEntries('rundown/list/*/cues/*'))].filter(([, { value }]) => value?.actions?.some(uses)).map(([at, { revision }]) => ({ key: at, revision }));
}
