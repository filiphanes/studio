/**
 * The notice the Inputs and Outputs panels show above their tables, read from the engine's own records: the
 * backend offline, the gst extension not running (`ext/gst`, `missing` when it is not installed), or the mixer
 * rendering in software (`gst/status` field `gpu.software`). An empty string when all is well.
 */
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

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
