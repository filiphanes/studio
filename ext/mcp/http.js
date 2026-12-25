/**
 * The HTTP half of MCP: Streamable HTTP with JSON replies.
 *
 * One POST carries one JSON-RPC message or a batch; the reply is the JSON-RPC answer, or `202` with no
 * body for a notification (or a batch of only notifications). A body that is not JSON is a `-32700`
 * parse error answered with HTTP 400. No session is created, so no `Mcp-Session-Id` is handed out, and
 * there is no server-initiated SSE stream: GET and DELETE answer 405 with `Allow: POST`, which the
 * transport allows a server that offers neither.
 *
 * `dispatch` is `createProtocol`'s function; this module is only the framing and stays testable on its
 * own.
 */

const error = (code, message) => ({ jsonrpc: '2.0', id: null, error: { code, message } });
const json = (status, body) => ({ status, headers: { 'content-type': 'application/json' }, body });

export function createHttp(dispatch) {
  return async function post(req) {
    let message = req?.body;
    if (typeof message === 'string') {
      try {
        message = JSON.parse(message);
      } catch {
        return json(400, error(-32700, 'parse error: the body is not JSON'));
      }
    }
    if (message === undefined || message === null) return json(400, error(-32600, 'invalid request: an empty body'));

    if (Array.isArray(message)) {
      // The messages of a batch are independent: run them together, answer in order.
      const replies = (await Promise.all(message.map((one) => dispatch(one)))).filter(Boolean);
      // A batch of notifications only: accepted, nothing to say.
      if (!replies.length) return { status: 202 };
      return json(200, replies);
    }

    const reply = await dispatch(message);
    if (!reply) return { status: 202 };
    return json(200, reply);
  };
}
