/**
 * HTTP client for the extension APIs (the extension `http` mounts, forwarded by the hub to
 * `ext.<id>.http`). One place that turns an HTTP response into the promise contract panels expect:
 * resolves with the parsed body; rejects with an Error carrying `.code`/`.status` (the HTTP status)
 * when the server answers with an error, and a plain Error with no `.code` when the request never got
 * through. That distinction is what lets callers tell "the backend said no" from "we're offline".
 */
export async function apiFetch(path, { method = 'GET', body, query, timeout = 8000, headers } = {}) {
  let url = path;
  if (query) {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== '')).toString();
    if (qs) url += `?${qs}`;
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  let res;
  try {
    res = await fetch(url, {
      method,
      signal: ctl.signal,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new Error(err.name === 'AbortError' ? `request "${path}" timed out` : `request "${path}": ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  const json = (res.headers.get('content-type') || '').includes('json');
  let data;
  try {
    data = json && text ? JSON.parse(text) : text;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const detail = data && typeof data === 'object' ? (data.detail ?? data.title) : undefined;
    throw Object.assign(new Error(detail || `${res.status} ${res.statusText}`), { code: res.status, status: res.status });
  }
  return data;
}
