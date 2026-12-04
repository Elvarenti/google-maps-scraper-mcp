import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callRemote, RemoteError, USER_AGENT } from '../src/remote.js';
import { startMockRemote, mapExporterLike, dropMidBody, TOOLS } from './helpers.js';

test('tools/list sends our User-Agent and never the API key', async (t) => {
  const remote = await startMockRemote(mapExporterLike());
  t.after(remote.close);

  const result = await callRemote('tools/list', undefined, { MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_API_KEY: 'maps_abc' });

  assert.deepEqual(result.tools, TOOLS);
  const [request] = remote.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.headers['user-agent'], USER_AGENT);
  assert.equal(request.headers.authorization, undefined);
  assert.equal(request.headers.accept, 'application/json');
  assert.equal(request.body.jsonrpc, '2.0');
  assert.equal(request.body.method, 'tools/list');
  assert.equal('params' in request.body, false);
});

test('API key is sent as a Bearer token and params pass through unchanged', async (t) => {
  const remote = await startMockRemote(mapExporterLike(() => ({ content: [] })));
  t.after(remote.close);
  const params = { name: 'search_places', arguments: { q: 'cafe', page: 2 } };

  await callRemote('tools/call', params, { MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_API_KEY: ' maps_abc \n' });

  assert.equal(remote.requests[0].headers.authorization, 'Bearer maps_abc');
  assert.deepEqual(remote.requests[0].body.params, params);
});

test('HTTP 401 explains whether the key is missing or rejected', async (t) => {
  const remote = await startMockRemote(() => ({ status: 401, json: { code: 10002 } }));
  t.after(remote.close);

  await assert.rejects(callRemote('tools/call', {}, { MAPEXPORTER_MCP_URL: remote.url }), /MAPEXPORTER_API_KEY is not set/);
  await assert.rejects(
    callRemote('tools/call', {}, { MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_API_KEY: 'bad' }),
    /rejected MAPEXPORTER_API_KEY/,
  );
});

test('JSON-RPC errors keep their code and data', async (t) => {
  const remote = await startMockRemote((body) => ({
    json: { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'Unknown tool', data: { name: 'x' } } },
  }));
  t.after(remote.close);

  await assert.rejects(callRemote('tools/call', {}, { MAPEXPORTER_MCP_URL: remote.url }), (error) => {
    assert.ok(error instanceof RemoteError);
    assert.equal(error.code, -32602);
    assert.equal(error.message, 'Unknown tool');
    assert.deepEqual(error.data, { name: 'x' });
    return true;
  });
});

test('non-2xx and unreachable endpoints become RemoteError', async (t) => {
  const remote = await startMockRemote(() => ({ status: 403, text: 'error code: 1010' }));
  t.after(remote.close);

  await assert.rejects(callRemote('tools/list', undefined, { MAPEXPORTER_MCP_URL: remote.url }), /HTTP 403: error code: 1010/);
  await assert.rejects(callRemote('tools/list', undefined, { MAPEXPORTER_MCP_URL: 'http://127.0.0.1:9/mcp' }), /Cannot reach/);
});

test('a connection dropped while reading the body becomes RemoteError', async (t) => {
  const remote = await startMockRemote(() => dropMidBody);
  t.after(remote.close);

  await assert.rejects(callRemote('tools/list', undefined, { MAPEXPORTER_MCP_URL: remote.url }), (error) => {
    assert.ok(error instanceof RemoteError);
    assert.equal(error.code, -32603);
    assert.match(error.message, /Connection lost while reading the response/);
    return true;
  });
});

test('the total timeout and the caller signal abort a stalled request', async (t) => {
  const remote = await startMockRemote(() => () => {});
  t.after(remote.close);

  await assert.rejects(
    callRemote('tools/list', undefined, { MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_TIMEOUT_MS: '50' }),
    /did not respond within 50 ms/,
  );
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(callRemote('tools/list', undefined, { MAPEXPORTER_MCP_URL: remote.url }, controller.signal), /Request cancelled/);
  for (const value of ['0', '1.5', 'abc']) {
    await assert.rejects(
      callRemote('tools/list', undefined, { MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_TIMEOUT_MS: value }),
      /MAPEXPORTER_TIMEOUT_MS must be a positive integer/,
    );
  }
});

test('HTTP 200 without a valid JSON-RPC result or error is rejected', async (t) => {
  const replies = [
    [(body) => ({ json: { jsonrpc: '2.0', id: body.id } }), /invalid JSON-RPC response/],
    [(body) => ({ json: { jsonrpc: '2.0', id: body.id, error: 'boom' } }), /invalid JSON-RPC response/],
    [(body) => ({ json: { jsonrpc: '2.0', id: body.id, result: null } }), /invalid JSON-RPC response/],
    [() => ({ json: [] }), /invalid JSON-RPC response/],
    [(body) => ({ json: { jsonrpc: '2.0', id: body.id + 1000, result: {} } }), /answered request \d+ with id \d+/],
    [() => ({ text: 'event: message\ndata: {}\n\n', contentType: 'text/event-stream' }), /non-JSON response \(Content-Type: text\/event-stream\)/],
  ];
  for (const [reply, expected] of replies) {
    const remote = await startMockRemote(reply);
    await assert.rejects(callRemote('tools/list', undefined, { MAPEXPORTER_MCP_URL: remote.url }), (error) => {
      assert.ok(error instanceof RemoteError);
      assert.equal(error.code, -32603);
      assert.match(error.message, expected);
      return true;
    });
    await remote.close();
  }
});

test('the API key is never sent over plain HTTP to a remote host', async () => {
  for (const url of ['http://mapexporter.example/mcp', 'http://10.0.0.1:8080/mcp']) {
    await assert.rejects(
      callRemote('tools/call', {}, { MAPEXPORTER_MCP_URL: url, MAPEXPORTER_API_KEY: 'maps_abc' }),
      /Refusing to send MAPEXPORTER_API_KEY over plain HTTP/,
    );
  }
});

test('the API key is redacted from error messages and data', async (t) => {
  const remote = await startMockRemote((body, headers) =>
    body.method === 'tools/list'
      ? { status: 500, text: `bad request, auth=${headers.authorization}` }
      : { json: { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: `echo ${headers.authorization}`, data: { auth: headers.authorization } } } },
  );
  t.after(remote.close);
  const env = { MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_API_KEY: 'maps_secret' };

  await assert.rejects(callRemote('tools/call', {}, env), (error) => {
    assert.equal(error.message, 'echo Bearer [REDACTED]');
    assert.deepEqual(error.data, { auth: 'Bearer [REDACTED]' });
    return true;
  });
  // A key-shaped value in the body is redacted even when the request did not carry it.
  const echoKey = await startMockRemote(() => ({ status: 500, text: 'leaked maps_secret' }));
  t.after(echoKey.close);
  await assert.rejects(callRemote('tools/list', undefined, { ...env, MAPEXPORTER_MCP_URL: echoKey.url }), /HTTP 500: leaked \[REDACTED\]$/);
});
