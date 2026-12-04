import http from 'node:http';

/**
 * Starts a local stand-in for the remote MCP endpoint.
 * `reply(body, headers)` returns `{ status, json }`, `{ status, text, contentType }`,
 * or a function that takes over the raw `res` (to stall or drop the connection).
 */
export async function startMockRemote(reply) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = JSON.parse(raw);
      requests.push({ method: req.method, headers: req.headers, body });
      const answer = reply(body, req.headers);
      if (typeof answer === 'function') return answer(res);
      const { status = 200, json, text, contentType = json === undefined ? 'text/plain' : 'application/json' } = answer;
      res.writeHead(status, { 'Content-Type': contentType });
      res.end(json === undefined ? text : JSON.stringify(json));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    requests,
    close: () => {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      return closed;
    },
  };
}

export const TOOLS = [
  { name: 'search_places', inputSchema: { type: 'object' } },
  { name: 'list_reviews', inputSchema: { type: 'object' } },
  { name: 'list_photos', inputSchema: { type: 'object' } },
];

/** A remote that answers tools/list anonymously and tools/call with `callResult`, like MapExporter. */
export function mapExporterLike(callResult) {
  return (body, headers) => {
    if (body.method === 'tools/list') return { json: { jsonrpc: '2.0', id: body.id, result: { tools: TOOLS } } };
    if (!headers.authorization) return { status: 401, json: { code: 10002, message: 'Missing authentication credentials' } };
    return { json: { jsonrpc: '2.0', id: body.id, result: callResult(body.params) } };
  };
}

export function collect() {
  let text = '';
  return { write: (chunk) => ((text += chunk), true), get text() { return text; } };
}

/** Sends headers and half of a declared body, then drops the connection. */
export function dropMidBody(res) {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
  res.write('{"jsonrpc":"2.0",');
  setTimeout(() => res.destroy(), 10);
}

/** Resolves once `predicate()` is truthy, polling every few milliseconds. */
export async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
