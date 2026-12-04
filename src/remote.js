import { createRequire } from 'node:module';

export const VERSION = createRequire(import.meta.url)('../package.json').version;
export const DEFAULT_MCP_URL = 'https://mapexporter.app/mcp';
// Cloudflare in front of MapExporter rejects some default library user agents, so always send our own.
export const USER_AGENT = `google-maps-scraper-mcp/${VERSION} (+https://github.com/Elvarenti/google-maps-scraper-mcp)`;
export const API_KEY_URL = 'https://mapexporter.app/dashboard/api/';

export class RemoteError extends Error {
  constructor(message, code = -32603, data = undefined) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

let nextId = 1;

/**
 * Sends one JSON-RPC request to the remote MapExporter MCP endpoint and returns its `result`.
 * The remote server is stateless, so no session or initialize handshake is needed.
 */
export async function callRemote(method, params, env = process.env) {
  const url = env.MAPEXPORTER_MCP_URL || DEFAULT_MCP_URL;
  const apiKey = (env.MAPEXPORTER_API_KEY || '').trim();
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': USER_AGENT,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = { jsonrpc: '2.0', id: nextId++, method };
  if (params !== undefined) body.params = params;

  let response;
  try {
    response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  } catch (error) {
    throw new RemoteError(`Cannot reach ${url}: ${error.cause?.message || error.message}`);
  }
  const text = await response.text();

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
    throw new RemoteError(`${url} returned a non-JSON response: ${text.slice(0, 300)}`);
  }
  if (message.error) {
    throw new RemoteError(message.error.message, message.error.code, message.error.data);
  }
  return message.result;
}
