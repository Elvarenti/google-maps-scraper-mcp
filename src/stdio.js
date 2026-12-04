import readline from 'node:readline';
import { callRemote, RemoteError, VERSION } from './remote.js';

// Newest first. The proxy only exposes tools, which every listed revision supports unchanged.
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const FORWARDED_METHODS = new Set(['tools/list', 'tools/call']);

function errorResponse(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

/**
 * Handles one JSON-RPC message from the stdio client.
 * Returns the response object, or null for notifications.
 */
export async function handleMessage(message, env = process.env) {
  if (message === null || typeof message !== 'object' || Array.isArray(message) || typeof message.method !== 'string') {
    return errorResponse(message?.id ?? null, -32600, 'Invalid Request');
  }
  const { id, method, params } = message;
  if (id === undefined) return null;

  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'google-maps-scraper-mcp', title: 'MapExporter Google Maps', version: VERSION },
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (!FORWARDED_METHODS.has(method)) return errorResponse(id, -32601, `Method not found: ${method}`);

  try {
    return { jsonrpc: '2.0', id, result: await callRemote(method, params, env) };
  } catch (error) {
    if (error instanceof RemoteError) return errorResponse(id, error.code, error.message, error.data);
    throw error;
  }
}

/** Serves MCP over newline-delimited JSON-RPC on stdin/stdout until stdin closes. */
export function serveStdio({ input = process.stdin, output = process.stdout, env = process.env } = {}) {
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const write = (response) => output.write(`${JSON.stringify(response)}\n`);

  lines.on('line', async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write(errorResponse(null, -32700, 'Parse error'));
      return;
    }
    const response = await handleMessage(message, env);
    if (response) write(response);
  });
  return lines;
}
