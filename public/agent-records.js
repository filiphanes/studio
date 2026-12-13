/**
 * The agents' status records of an extension, `ext/<id>/<agent>` (core/src/ext.rs). Each names the session of the
 * agent that wrote it (`zid`), and counts only while that agent's token `svc/studio-agent/<zid>` is up: a departed
 * agent's last record says nothing about the show (docs/MESH.md "Local launch"). The agents that remain delete such
 * records after a minute; until then every reader skips them through this module.
 *
 *   const agents = followAgents(bus.alive.bind(bus), () => …);   // agents.zids: the live agents' zids; agents.off()
 *   liveRecords(records, agents.zids)                             // the records that count
 *   await liveAgents(bus.alive.bind(bus))                         // the live zids once (a backend's startup check)
 *
 * Plain ESM with no imports: the browser (public/extensions.js) and Node backends (playout, rundown) share it.
 */

export const AGENT_TOKENS = 'svc/studio-agent/*';

/** The zid a `svc/studio-agent/<zid>` token key names. */
export const agentZid = (key) => key.split('/')[2] ?? '';

/** Whether a status record's agent is live. */
export const isLive = (rec, zids) => typeof rec?.zid === 'string' && zids.has(rec.zid);

/** The records whose agent is live. */
export const liveRecords = (records, zids) => records.filter((rec) => isLive(rec, zids));

/**
 * Follows the live agents through `alive(pattern, fn)` (the bus client's token follower). `onChange` runs after each
 * change; `ready` resolves once the tokens that exist already are in.
 */
export function followAgents(alive, onChange = () => {}) {
  const zids = new Set();
  const off = alive(AGENT_TOKENS, (key, up) => {
    const zid = agentZid(key);
    if (up === zids.has(zid)) return;
    if (up) zids.add(zid);
    else zids.delete(zid);
    onChange(zids);
  });
  return { zids, off, ready: off.ready ?? Promise.resolve() };
}

/** The live agents' zids, once. */
export async function liveAgents(alive) {
  const agents = followAgents(alive);
  await agents.ready;
  agents.off();
  return agents.zids;
}
