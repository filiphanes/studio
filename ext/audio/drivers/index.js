/**
 * The desks this extension speaks to, by the `type` of `channel/audio/<desk>`. A driver:
 *
 *   type, label, port                  `port` of its address when none is typed; none for one that is no machine on the network
 *   probes: [{ port, packet }], parseProbe(datagram) → { type, name, model, firmware, serial } | null     optional: can be found
 *   target(address) → { host, port } | null                       optional: an address that is not host[:port]
 *   nearby({ bus, kv }) → Promise<[{ type, name, model, firmware, serial, address }]>       optional: the ones on this hub, found without a network
 *   connect({ host, port, bus, kv, onReport(param, value), onEvent(what, strip), onClose(message), warn }) → Promise<session>
 *
 * A session is one connection and does not reconnect; one that is lost has forgotten everything it had queued, and the
 * backend opens a new one. That is what keeps an old level from reaching a desk that comes back.
 *
 *   desk, identity: { name, model, firmware, serial }, locked          what it is (lib/model.js), and whether it refuses sets now
 *   sync(params)                       reads them; every value comes as a report, also the ones asked for below
 *   define(param, { fresh }) → schema | null       read(param) → value | undefined       write(param, value) → what the desk holds then
 *   detail(strip) → Map(param → schema)            everything the strip, effect unit or patch has
 *   scenes() → { show, index | null, list: [{ index, name }] }          recall(index)
 *   meters(onLevels([[kind, n, { in, out, gate, dyn }]])) → stop        optional
 *   effectMeters(onLevels([['rack', n, { inL, inR, outL, outR, take1 … take10 }]])) → stop        optional
 *   spectrum(onFrame(bytes)) → stop    optional, with `desk.rta`: a frame of lib/model.js each time the desk sends one
 *   pollScenes                         true when the desk does not tell of a scene added
 *
 * Events: `locked`; `scene` (another scene, so anything may have changed); `scenes` (the list); `moved` (every value may
 * have changed); `shape` (the strip has other parameters now; none named: any may); `desk` (it has other strips now, and
 * `desk` is another object).
 */
import { x32, xair } from './osc/index.js';
import playout from './playout/index.js';
import sq from './sq/index.js';
import wing from './wing/index.js';

export const DRIVERS = [wing, x32, xair, sq, playout];
