/**
 * A page outlives its hub: when the hub it came from is gone and another hub of the show answers, the page opens there
 * (docs/MESH.md "Failure behaviour"). The whole page goes, not only its bus: the files it shows and the modules it has
 * yet to load come from the hub's address too. Until then it stays as it is, an output with its last picture.
 *
 *  - While it is connected, a page knows the show's other hubs: what each says of itself on `hub/agent/<zid>`.
 *  - A hub that is back within AWAY, or that answers at all, keeps its pages. None of them goes back later by itself.
 *  - What this browser keeps for the studio (the storage keys `studio.…`: who works here, the language, unsaved text)
 *    belongs to an address, so it goes along, in the fragment of the new one, and is stored there before any module reads it.
 *  - A page inside another one (a preview) goes with that one. A page over HTTPS came through a proxy, which knows its
 *    hubs itself; the browser would not let it ask one over HTTP.
 */
import { fetchHubInfo } from './hub-info.js';

/** How long the hub may be away before the page looks for another, how often it looks again, and how long a hub has to answer. */
const AWAY = 5000;
const AGAIN = 3000;
const ANSWER = 1500;
const CARRIED = '#studio-moved=';
const STORES = ['localStorage', 'sessionStorage'];

const inPage = typeof window !== 'undefined' && typeof location !== 'undefined';

if (inPage && location.hash.startsWith(CARRIED)) {
  try {
    const carried = JSON.parse(decodeURIComponent(location.hash.slice(CARRIED.length)));
    for (const name of STORES) for (const [key, value] of Object.entries(carried[name] ?? {})) if (key.startsWith('studio.')) window[name].setItem(key, value);
  } catch {
    /* cut short, or private mode: the page starts as a new one */
  }
  history.replaceState(history.state, '', location.pathname + location.search);
}

function moveTo(origin) {
  const carried = {};
  for (const name of STORES) {
    try {
      carried[name] = Object.fromEntries(Object.entries(window[name]).filter(([key]) => key.startsWith('studio.')));
    } catch {
      /* private mode */
    }
  }
  console.warn(`[bus] ${location.origin} is gone: this page goes on at ${origin}`);
  location.replace(`${origin}${location.pathname}${location.search}${CARRIED}${encodeURIComponent(JSON.stringify(carried))}`);
}

/** The first of a hub's addresses where that hub answers, else null. */
const addressOf = (hub) =>
  Promise.any(
    // This page's own host name as well: two hubs on one machine, reached as localhost.
    [...new Set([...(hub.addresses ?? []), location.hostname])].map(async (host) => {
      const origin = `http://${host}:${hub.port}`;
      const info = (await fetchHubInfo(origin, { timeout: ANSWER }))?.info;
      if (info?.name !== hub.name || (info.zenoh?.namespace ?? null) !== (hub.zenoh?.namespace ?? null)) throw new Error('another hub, or none');
      return origin;
    }),
  ).catch(() => null);

/** Makes this page follow the show when the hub of `bus` goes (bus-client.js, for a page's own bus). */
export function followHubs(bus) {
  if (!inPage || window.top !== window || location.protocol !== 'http:') return;
  let hubs = []; // the show's other hubs, the next to lead first
  let listing = null;
  let looking = null;
  const away = () => bus.status !== 'online' && bus.status !== 'idle';

  const list = async () => {
    const all = await bus.requestAll('hub/agent/*').catch(() => null);
    if (!all?.size) return; // offline: the last list is what counts now
    const own = bus.server?.zenoh?.zid;
    hubs = [...all.values()]
      .filter((hub) => hub?.site === 'venue' && hub.zenoh?.zid !== own)
      .sort((a, b) => a.rank - b.rank || (a.zenoh.zid < b.zenoh.zid ? -1 : 1));
  };
  // A hub's token comes or goes: a burst of them is one request.
  bus.alive('svc/studio-agent/*', () => {
    clearTimeout(listing);
    listing = setTimeout(list, 300);
  });

  const look = async () => {
    const [own, ...others] = await Promise.all([fetchHubInfo(location.origin, { timeout: ANSWER }), ...hubs.map(addressOf)]);
    looking = null;
    if (!away()) return;
    const origin = own ? null : others.find(Boolean);
    if (origin) moveTo(origin);
    else looking = setTimeout(look, AGAIN);
  };
  bus.on('status', () => {
    if (away()) looking ??= setTimeout(look, AWAY);
    else clearTimeout(looking), (looking = null);
  });
}
