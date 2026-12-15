# MCP

A [Model Context Protocol](https://modelcontextprotocol.io) server for agents, run by the hub: one
HTTP endpoint on the hub's own port, `http://<agent>:8080/mcp`, and six tools that let an agent find
out what the show can do and then do it.

It is an extension like any other (`"http": ["/mcp"]` in the manifest), so it starts and stops with the
hub, and an agent that can reach the hub can reach it.

## The design: describe the surface, not the show

Tool descriptions stay one sentence each. Nothing here lists the extensions, commands or keys of a
particular show, because that list is already declared in every manifest and would be wrong here the
day after it was written. Instead `studio_catalog` is the discovery document: it reads the catalog
domain and answers with what actually exists on this hub.

| Tool | What it does |
| --- | --- |
| `studio_catalog` | The index of extensions (id, name, version, enabled, command ids, key addresses, panels, outputs), or one extension's full declaration with `ext`: every command and the key that runs it, every property address and schema, events, outputs, panels, contributions. `q` filters, `limit` caps. |
| `studio_get` | A KV key's value, or every value under a key expression (`lyrics/**`). |
| `studio_put` | A KV write: `kv.put`, so the owner validates, coerces and may refuse it; `merge` for a partial record, `delete` to remove the key. |
| `studio_watch` | A KV pattern for `ms` (default 1 s): the replay and everything that changed in the window, with revisions. |
| `studio_request` | One request to a bus endpoint (`lyrics/@search`, `playout/whep/...`), with its reply. |
| `studio_call` | One command by its `<extension>.<id>`, sent to `<extension>/@command/<id>`. |

The division is the Studio contract's own: state is KV (`get`/`put`/`watch`), operations are
queryables (`request`), and commands are the named subset of operations (`call`). An agent needs no
other vocabulary.

## Transport

Streamable HTTP, JSON replies:

- `POST /mcp` with a JSON-RPC message or batch. Notifications (no `id`) are answered `202` with no
  body. A body that is not JSON is a `-32700` parse error with HTTP 400.
- No session is created, so no `Mcp-Session-Id` is handed out.
- No server-initiated SSE stream: `GET` and `DELETE` answer `405` with `Allow: POST`.
- `initialize` echoes a requested protocol version that looks like a date (`YYYY-MM-DD`) and answers
  the newest known one (`2025-06-18`) otherwise; the tools surface is the same across revisions.

## Security

The hub assumes a trusted LAN and this extension inherits that: no authentication, and anyone who can
reach the endpoint can read and write KV and run commands, exactly like any other bus client. Do not
expose the hub's HTTP port to an untrusted network.

## Files

| File | What it holds |
| --- | --- |
| `backend.js` | Activation: builds the tools and protocol, serves `ext/mcp/@http` |
| `server/mcp.js` | JSON-RPC methods (`initialize`, `ping`, `tools/list`, `tools/call`), notifications, errors |
| `server/http.js` | The Streamable HTTP framing (POST, batches, 202, parse errors) |
| `server/tools.js` | The six tool definitions and their handlers |
| `server/catalog.js` | The catalog snapshot: `catalog/<id>` records, `config/ext/<id>` state, index and detail shapes |
| `test/mcp.test.mjs` | Protocol, tools, catalog and the HTTP route, against a stand-in hub |

## Trying it

With the hub running:

```sh
curl -s http://127.0.0.1:8080/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

curl -s http://127.0.0.1:8080/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"studio_catalog","arguments":{"ext":"lyrics"}}}'
```

Tests need no hub: `node --test ext/mcp/test`.
