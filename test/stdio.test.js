import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { handleMessage, PROTOCOL_VERSIONS } from '../src/stdio.js';
import { startMockRemote, mapExporterLike, TOOLS } from './helpers.js';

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
