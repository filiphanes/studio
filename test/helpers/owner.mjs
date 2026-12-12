/**
 * A stand-in owner for tests that write keys no extension owns (`probe/…`, `t/…`): it answers `set/<root>/**`
 * the way an owner does (validate nothing, write the value, reply `{ ok, value, revision }`), so a client's
 * `kv.put` and Logic's outputs reach KV under the one-writer model (docs/MESH.md).
 *
 *   const stop = standIn(bus, 'probe');
 */
import { keyOfSet } from '../../public/keyexpr.js';

export function standIn(bus, root) {
  return bus.serve(`set/${root}/**`, async (data, key, { parameters = '' } = {}) => {
    const k = keyOfSet(key);
    if (parameters.split(';').includes('delete')) {
      await bus.kv.remove(k);
      return { ok: true, value: null };
    }
    const value = data ?? null;
    const { revision } = await bus.kv.write(k, value);
    return { ok: true, value, revision };
  });
}
