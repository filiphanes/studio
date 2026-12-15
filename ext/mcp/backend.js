/**
 * MCP backend: the Model Context Protocol server an agent talks to.
 *
 * One HTTP mount and one JSON-RPC dispatcher. The manifest lists `"http": ["/mcp"]`, so the hub forwards
 * /mcp on its own port here as `ext/mcp/@http`; `server/http.js` is the Streamable HTTP framing (POST,
 * JSON replies, no SSE stream), `server/mcp.js` the protocol methods, `server/tools.js` the six tools
 * and `server/catalog.js` the discovery document they read from the catalog domain.
 *
 * Why the descriptions are so short: an agent does not need the show described to it up front. It
 * needs to know that `studio_catalog` answers what exists, and the five verbs to act on the answer.
 * Anything else would be a copy of the manifests, which are already the declaration and would go stale
 * here the day an extension changes.
 */
import { handle } from '../../sdk/node/ext-http.js';
import { createHttp } from './server/http.js';
import { createProtocol } from './server/mcp.js';
import { createTools } from './server/tools.js';

export async function activate(ctx) {
  const { definitions, handlers } = createTools(ctx);
  const dispatch = createProtocol({
    tools: handlers,
    definitions,
    serverInfo: { name: 'studio-mcp', version: ctx.extension.version ?? '0.0.0' },
    instructions:
      'Call studio_catalog first: it lists every extension, command and KV key this Studio offers. Then use studio_call, studio_get, studio_put, studio_watch or studio_request.',
  });
  const post = createHttp(dispatch);
  const only = /^\/(?:mcp\/?)?$/;
  const routes = [
    ['POST', only, (_match, req) => post(req)],
    [
      'GET',
      only,
      () => ({
        status: 405,
        headers: { allow: 'POST' },
        body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'this endpoint takes POST JSON-RPC; it offers no SSE stream' } },
      }),
    ],
    [
      'DELETE',
      only,
      () => ({
        status: 405,
        headers: { allow: 'POST' },
        body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'this MCP server keeps no session to delete' } },
      }),
    ],
  ];
  const stop = ctx.bus.serve(
    `ext/${ctx.extension.id}/@http`,
    handle(routes, (err, req) => ctx.warn(`mcp: ${req.method} ${req.path}: ${err.message}`)),
  );
  if (stop?.ready) await stop.ready;
  ctx.log(`mcp: JSON-RPC on /mcp, ${definitions.length} tools`);
  return () => stop?.();
}
