/**
 * The extension HTTP router: one implementation of the `ext.<id>.http` contract every backend serves so
 * the hub can forward an extension's declared `http` prefix to it. A backend builds a route table of
 * `[method, pathRegExp, handler]` and returns `handle(routes)` from `activate`; the hub sends
 * `{ method, path, query, headers, body }` and expects `{ status?, headers?, body?, redirect? }`.
 *
 * Pure (no bus, no DOM) so a Node backend and a browser panel can both import it. Errors thrown from a
 * handler become RFC7807 problem responses carrying the HTTP status in the body and headers, matching
 * what the hub's `/api` and the OGraf Server API already return.
 *
 * A handler may return `{ status, headers, body }` or `{ status, headers, redirect }` directly, or
 * `{ status, headers, bodyBase64 }` for binary data (the hub decodes it and writes the bytes).
 */
export class ApiError extends Error {
  constructor(status, message, title) {
    super(message);
    this.status = status;
    this.code = status; // the HTTP status a client sees as `err.code`
    this.title = title;
  }
}
export const notFound = (what) => new ApiError(404, `${what} not found`, 'Not Found');
export const badRequest = (msg) => new ApiError(400, msg, 'Bad Request');

export const problem = (status, title, detail, instance) => ({
  status,
  headers: { 'content-type': 'application/problem+json; charset=utf-8' },
  body: { title, status, detail, instance },
});

/** Build the `ext.<id>.http` handler from a route table. A handler's return value is the response body. */
export function handle(routes, onError) {
  return async (req) => {
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const pathOnly = String(req.path ?? '/').replace(/\/+$/, '') || '/';
    let allowed = null;
    for (const [m, re, fn] of routes) {
      const match = re.exec(pathOnly);
      if (!match) continue;
      if (m !== method) {
        allowed = [...(allowed ?? []), m];
        continue;
      }
      try {
        // req.path comes from Go's already-decoded r.URL.Path, so path captures are decoded as-is.
        const out = await fn(match.slice(1), req);
        return out?.redirect || out?.bodyBase64 != null ? out : { status: 200, body: out };
      } catch (err) {
        // A handler error carries its HTTP status on `status` (or `code`); anything else is a 500.
        const status = typeof err?.status === 'number' ? err.status : typeof err?.code === 'number' && err.code >= 400 && err.code <= 599 ? err.code : 500;
        onError?.(err, req);
        return problem(status, err?.title ?? (status === 500 ? 'Internal Server Error' : 'Error'), err?.message ?? 'error', req.path);
      }
    }
    return allowed
      ? { ...problem(405, 'Method Not Allowed', `use ${allowed.join(', ')}`, req.path), headers: { allow: allowed.join(', '), 'content-type': 'application/problem+json' } }
      : problem(404, 'Not Found', `no endpoint ${req.path}`, req.path);
  };
}
