/**
 * The notice the Inputs and Outputs panels show above their tables, read from the engine's own records: the
 * backend offline, the gst extension not running (its live agents' `ext/gst/<agent>` records, `missing` when no agent runs
 * it), or the mixer rendering in software (`gst/status` field `gpu.software`). An empty string when all is well.
 */

import { isObj } from '@studio/util';

// The most alive of the agents' records: the engine runs somewhere if any agent runs it.
const RANK = ['running', 'restarting', 'starting', 'crashed', 'stopped', 'disabled', 'elsewhere'];
const rank = (rec) => {
  const i = RANK.indexOf(rec?.status);
  return i < 0 ? RANK.length : i;
};

/** The gst extension's record that speaks for the show, from the live agents' `ext/gst/<agent>` records; undefined when none. */
export function engineRecord(records) {
  return records.filter(isObj).reduce((best, rec) => (best === undefined || rank(rec) < rank(best) ? rec : best), undefined);
}

export function engineNotice(t, { online, ext, status }) {
  if (!online) return t('offline');
  const state = isObj(ext) && typeof ext.status === 'string' && ext.status ? ext.status : 'missing';
  if (state !== 'running') {
    const key = `engine.${state}`;
    const label = t(key);
    return t('io.engineNotRunning', { state: label === key ? state : label });
  }
  if (isObj(status) && status.gpu?.software === true) return t('io.engineSoftware');
  return '';
}
