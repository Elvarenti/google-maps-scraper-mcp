import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { handleMessage, serveStdio, PROTOCOL_VERSIONS } from '../src/stdio.js';
import { startMockRemote, mapExporterLike, dropMidBody, waitFor, TOOLS } from './helpers.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

test('initialize answers locally and negotiates the protocol version', async () => {
  const supported = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, {});
  assert.equal(supported.result.protocolVersion, '2025-03-26');
  assert.deepEqual(supported.result.capabilities, { tools: {} });
  assert.equal(supported.result.serverInfo.name, 'google-maps-scraper-mcp');

  const unknown = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, {});
  assert.equal(unknown.result.protocolVersion, PROTOCOL_VERSIONS[0]);
});

test('ping, notifications, unknown methods and invalid messages', async () => {
  assert.deepEqual(await handleMessage({ jsonrpc: '2.0', id: 3, method: 'ping' }, {}), { jsonrpc: '2.0', id: 3, result: {} });
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, {}), null);
  assert.equal((await handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, {})).error.code, -32601);
  assert.equal((await handleMessage([], {})).error.code, -32600);
});

test('invalid JSON-RPC envelopes and ids are rejected with -32600', async () => {
  const cases = [
    [{ id: 1, method: 'ping' }, 1],
    [{ jsonrpc: '1.0', id: 'a', method: 'ping' }, 'a'],
    [{ jsonrpc: '2.0', id: null, method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: [1], method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: 2 }, 2],
    [null, null],
  ];
  for (const [message, id] of cases) {
    assert.deepEqual(await handleMessage(message, {}), { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } }, JSON.stringify(message));
  }
  assert.deepEqual(await handleMessage({ jsonrpc: '2.0', id: 'req-1', method: 'ping' }, {}), { jsonrpc: '2.0', id: 'req-1', result: {} });
});

test('a remote 200 without result or error becomes a -32603 response', async (t) => {
  const remote = await startMockRemote((body) => ({ json: { jsonrpc: '2.0', id: body.id } }));
  t.after(remote.close);

  const response = await handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/list' }, { MAPEXPORTER_MCP_URL: remote.url });
  assert.equal(response.id, 6);
  assert.equal('result' in response, false);
  assert.equal(response.error.code, -32603);
  assert.match(response.error.message, /invalid JSON-RPC response/);
});

function startServer(env) {
  const input = new PassThrough();
  const responses = [];
  const lines = serveStdio({ input, output: { write: (chunk) => responses.push(JSON.parse(chunk)) }, env });
  return { send: (message) => input.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`), responses, close: () => lines.close() };
}

test('JSON-RPC batches answer every request and stay silent for notification-only batches', async (t) => {
  const server = startServer({});
  t.after(server.close);

  server.send([
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'resources/list' },
    { jsonrpc: '2.0', id: null, method: 'ping' },
  ]);
  await waitFor(() => server.responses.length === 1);
  server.send([{ jsonrpc: '2.0', method: 'notifications/initialized' }]);
  server.send('[]');
  await waitFor(() => server.responses.length === 2);
  server.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
  await waitFor(() => server.responses.length === 3);

  const [batch, empty, single] = server.responses;
  assert.deepEqual(batch, [
    { jsonrpc: '2.0', id: 1, result: {} },
    { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'Method not found: resources/list' } },
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
  ]);
  assert.deepEqual(empty, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  assert.deepEqual(single, { jsonrpc: '2.0', id: 3, result: {} });
});

test('notifications/cancelled aborts the remote call and suppresses its response', async (t) => {
  let remoteClosed = false;
  const remote = await startMockRemote(() => (res) => res.on('close', () => (remoteClosed = true)));
  t.after(remote.close);
  const server = startServer({ MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_API_KEY: 'maps_x' });
  t.after(server.close);

  server.send({ jsonrpc: '2.0', id: 'call-1', method: 'tools/call', params: { name: 'list_photos', arguments: { fid: '0x1:0x2' } } });
  await waitFor(() => remote.requests.length === 1);
  server.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'call-1', reason: 'user' } });
  await waitFor(() => remoteClosed);
  server.send({ jsonrpc: '2.0', id: 9, method: 'ping' });
  await waitFor(() => server.responses.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(server.responses, [{ jsonrpc: '2.0', id: 9, result: {} }]);
});

test('tools/call without a key returns a JSON-RPC error with the setup hint', async (t) => {
  const remote = await startMockRemote(mapExporterLike(() => ({})));
  t.after(remote.close);

  const response = await handleMessage(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'search_places', arguments: { q: 'cafe' } } },
    { MAPEXPORTER_MCP_URL: remote.url },
  );
  assert.equal(response.id, 5);
  assert.match(response.error.message, /MAPEXPORTER_API_KEY is not set/);
});

test('stdio process answers initialize and anonymous tools/list end to end', async (t) => {
  const remote = await startMockRemote(mapExporterLike());
  t.after(remote.close);
  const child = spawn(process.execPath, [CLI], {
    env: { ...process.env, MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_API_KEY: '' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());

  const responses = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    responses.push(...lines.map((line) => JSON.parse(line)));
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  child.stdin.write('not json\n');
  child.stdin.end();
  await once(child, 'exit');

  const byId = Object.fromEntries(responses.map((response) => [response.id, response]));
  assert.equal(responses.length, 3);
  assert.equal(byId[1].result.protocolVersion, '2025-06-18');
  assert.deepEqual(byId[2].result.tools, TOOLS);
  assert.equal(byId[null].error.code, -32700);
});

test('stdio process survives a remote that drops the connection mid-body', async (t) => {
  const remote = await startMockRemote(() => dropMidBody);
  t.after(remote.close);
  const child = spawn(process.execPath, [CLI], {
    env: { ...process.env, MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_API_KEY: 'maps_x' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());

  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_places', arguments: { q: 'cafe' } } })}\n`);
  await waitFor(() => output.includes('\n'), 5000);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  child.stdin.end();
  const [code] = await once(child, 'exit');

  const [failed, ping] = output.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(code, 0);
  assert.equal(failed.id, 1);
  assert.equal(failed.error.code, -32603);
  assert.match(failed.error.message, /Connection lost while reading the response/);
  assert.deepEqual(ping, { jsonrpc: '2.0', id: 2, result: {} });
});
