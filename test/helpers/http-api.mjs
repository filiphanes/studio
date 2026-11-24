/**
 * Test-side HTTP driver: stands in for the NATS request/reply (`bus.request`) these integration tests
 * used before the frontend moved to HTTP. It maps the old subject + payload shape onto the extension
 * HTTP mounts the panels now call, so the test call sites stay readable and exercise the real path.
 *
 * `makeRequest(base)` returns a `request(subject, data, opts)` with the same contract the old
 * `bus.request` had: resolve with the decoded body, reject on a backend error (`.code` = status) or a
 * network failure. `opts.timeout` is honoured per call (used by the fast readiness probes).
 */
import { apiFetch } from '../../public/http.js';

export function makeRequest(base) {
  return async (subject, data, opts = {}) => {
    const timeout = opts.timeout;
    switch (subject) {
      case 'ograf.api': {
        const { op, ...rest } = data ?? {};
        if (op === 'graphics') return apiFetch(`${base}/ograf/v1/panel/graphics`, { timeout });
        if (op === 'presets') return apiFetch(`${base}/ograf/v1/panel/presets`, { timeout });
        if (op === 'graphic') return apiFetch(`${base}/ograf/v1/panel/graphic/${encodeURIComponent(rest.graphicId ?? '')}`, { timeout });
        return apiFetch(`${base}/ograf/v1/panel/${encodeURIComponent(op)}`, { method: 'POST', body: rest, timeout });
      }
      case 'lyrics.folders':
        return apiFetch(`${base}/lyrics/v1/folders`, { timeout });
      case 'lyrics.folder':
        return apiFetch(`${base}/lyrics/v1/folder`, { query: { folder: data }, timeout });
      case 'lyrics.search':
        return apiFetch(`${base}/lyrics/v1/search`, { query: data, timeout });
      case 'lyrics.lists':
        return apiFetch(`${base}/lyrics/v1/lists`, { timeout });
      case 'rundown.info':
        return apiFetch(`${base}/rundown/v1/info`, { timeout });
      default:
        throw new Error(`test request: no HTTP route for "${subject}"`);
    }
  };
}
