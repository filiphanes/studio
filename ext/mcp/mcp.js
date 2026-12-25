/**
 * MCP over JSON-RPC 2.0: the methods an agent needs to discover and drive the show, and nothing else.
 *
 * The surface is deliberately small. `initialize` sets the contract, `tools/list` offers six tools whose
 * descriptions are one sentence each, and `tools/call` runs them. Discovery is not in the descriptions:
 * `studio_catalog` answers with what this Studio actually offers (extensions, commands, KV keys, events,
 * outputs, panels), so a feature added by any extension reaches an agent without an MCP change and
 * without a description here going stale.
 *
 * Protocol versions: the tools surface is the same across the revisions that matter, so a client's
 * requested version is echoed when it looks like a date (YYYY-MM-DD), and the newest known one is
 * answered otherwise. A JSON-RPC notification (no id) is never answered. Errors are JSON-RPC errors
 * for the envelope (unknown method, unknown tool) and a `tools/call` result with `isError` for what a
 * tool itself reports, which is what the MCP spec asks for.
 */

/** The newest MCP revision this server knows. */
export const PROTOCOL_VERSION = '2025-06-18';

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** A tool's result as the text content of a `tools/call` reply. Strings stay strings; anything else is JSON. */
const text = (value) => (typeof value === 'string' ? value : JSON.stringify(value ?? null));

/**
 * Build the message dispatcher.
 * `tools` are the handlers by name, `definitions` the `tools/list` entries (name, one-sentence
 * description, inputSchema), `serverInfo` the `initialize` identity and `instructions` a short hint
 * shown to the agent once. Returns `async (message) => reply | null` (null for a notification).
 */
export function createProtocol({ tools, definitions, serverInfo, instructions }) {
  const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  return async function dispatch(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return fail(null, -32600, 'invalid request');
    const { id, method, params } = message;
    // A notification has no id and gets no reply, whatever it is.
    if (id === undefined) return null;
    if (typeof method !== 'string') return fail(id, -32600, 'invalid request');

    switch (method) {
      case 'initialize':
        return reply(id, {
          protocolVersion: isDate(params?.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo,
          instructions,
        });
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        return reply(id, { tools: definitions });
      case 'tools/call': {
        const name = params?.name;
        const run = Object.hasOwn(tools, name) ? tools[name] : null;
        if (!run) return fail(id, -32602, `unknown tool "${name}"`);
        try {
          return reply(id, { content: [{ type: 'text', text: text(await run(params?.arguments ?? {})) }] });
        } catch (err) {
          const body = { error: err?.message ?? String(err), code: typeof err?.code === 'string' ? err.code : 'failed' };
          return reply(id, { content: [{ type: 'text', text: text(body) }], isError: true });
        }
      }
      default:
        return fail(id, -32601, `unknown method "${method}"`);
    }
  };
}
