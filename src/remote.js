import { createRequire } from 'node:module';

export const VERSION = createRequire(import.meta.url)('../package.json').version;
export const DEFAULT_MCP_URL = 'https://mapexporter.app/mcp';
// Cloudflare in front of MapExporter rejects some default library user agents, so always send our own.
export const USER_AGENT = `google-maps-scraper-mcp/${VERSION} (+https://github.com/Elvarenti/google-maps-scraper-mcp)`;
export const API_KEY_URL = 'https://mapexporter.app/dashboard/api/';
// Covers the server's longest tool budget (photo collection runs up to 195 s) plus network overhead.
export const DEFAULT_TIMEOUT_MS = 200_000;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export class RemoteError extends Error {
  constructor(message, code = -32603, data = undefined) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

let nextId = 1;

function timeoutFrom(env) {
  const raw = env.MAPEXPORTER_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_TIMEOUT_MS;
  if (!/^\d+$/.test(raw) || !(Number(raw) > 0) || !Number.isSafeInteger(Number(raw))) {
    throw new RemoteError(`MAPEXPORTER_TIMEOUT_MS must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

function isErrorObject(error) {
  return error !== null && typeof error === 'object' && Number.isInteger(error.code) && typeof error.message === 'string';
}

/**
 * Sends one JSON-RPC request to the remote MapExporter MCP endpoint and returns its `result`.
 * The remote server is stateless, so no session or initialize handshake is needed.
 * Only `tools/call` carries the API key. Every failure, including `signal` aborts, rejects with RemoteError.
 */
export async function callRemote(method, params, env = process.env, signal = undefined) {
  const apiKey = (env.MAPEXPORTER_API_KEY || '').trim();
  try {
    return await send(method, params, env, signal, apiKey);
  } catch (error) {
    // The endpoint may echo request headers back; never let the key reach stderr or the MCP client.
    if (apiKey) {
      error.message = error.message.replaceAll(apiKey, '[REDACTED]');
      if (error.data !== undefined) error.data = JSON.parse(JSON.stringify(error.data).replaceAll(apiKey, '[REDACTED]'));
    }
    throw error;
  }
}

async function send(method, params, env, signal, apiKey) {
  const url = env.MAPEXPORTER_MCP_URL || DEFAULT_MCP_URL;
  const timeoutMs = timeoutFrom(env);
  let target;
  try {
    target = new URL(url);
  } catch {
    throw new RemoteError(`MAPEXPORTER_MCP_URL is not a valid URL: ${url}`);
  }

  const sendKey = method === 'tools/call' && apiKey !== '';
  if (sendKey && target.protocol === 'http:' && !LOOPBACK_HOSTS.has(target.hostname)) {
    throw new RemoteError(`Refusing to send MAPEXPORTER_API_KEY over plain HTTP to ${target.host}. Use an https:// MAPEXPORTER_MCP_URL`);
  }
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT };
  if (sendKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = { jsonrpc: '2.0', id: nextId++, method };
  if (params !== undefined) body.params = params;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) controller.abort();

  let response;
  let text;
  let phase = 'Cannot reach';
  try {
    response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
    phase = 'Connection lost while reading the response from';
    text = await response.text();
  } catch (error) {
    if (signal?.aborted) throw new RemoteError('Request cancelled');
    if (controller.signal.aborted) throw new RemoteError(`${url} did not respond within ${timeoutMs} ms (MAPEXPORTER_TIMEOUT_MS)`);
    throw new RemoteError(`${phase} ${url}: ${error.cause?.message || error.message}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }

  if (response.status === 401) {
    throw new RemoteError(
      apiKey
        ? `MapExporter rejected MAPEXPORTER_API_KEY (HTTP 401). Check or create a key at ${API_KEY_URL}`
        : `MAPEXPORTER_API_KEY is not set. Create a key at ${API_KEY_URL}`,
    );
  }
  if (!response.ok) {
    throw new RemoteError(`${url} returned HTTP ${response.status}: ${text.slice(0, 300)}`);
  }

  let message;
  try {
    message = JSON.parse(text);
  } catch {
    const contentType = response.headers.get('content-type') || 'none';
    throw new RemoteError(`${url} returned a non-JSON response (Content-Type: ${contentType}): ${text.slice(0, 300)}`);
  }
  const isObject = message !== null && typeof message === 'object' && !Array.isArray(message);
  if (isObject && message.id !== undefined && message.id !== body.id) {
    throw new RemoteError(`${url} answered request ${body.id} with id ${JSON.stringify(message.id)}`);
  }
  if (isObject && isErrorObject(message.error)) {
    throw new RemoteError(message.error.message, message.error.code, message.error.data);
  }
  const { result } = isObject ? message : {};
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new RemoteError(`${url} returned an invalid JSON-RPC response: ${text.slice(0, 300)}`);
  }
  return result;
}
