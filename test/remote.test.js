import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callRemote, RemoteError, USER_AGENT } from '../src/remote.js';
import { startMockRemote, mapExporterLike, TOOLS } from './helpers.js';

test('anonymous tools/list sends our User-Agent and no Authorization', async (t) => {
  const remote = await startMockRemote(mapExporterLike());
  t.after(remote.close);

  const result = await callRemote('tools/list', undefined, { MAPEXPORTER_MCP_URL: remote.url });

  assert.deepEqual(result.tools, TOOLS);
  const [request] = remote.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.headers['user-agent'], USER_AGENT);
  assert.equal(request.headers.authorization, undefined);
  assert.equal(request.headers.accept, 'application/json, text/event-stream');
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
