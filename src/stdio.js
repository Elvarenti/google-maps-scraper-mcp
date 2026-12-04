import readline from 'node:readline';
import { callRemote, RemoteError, VERSION } from './remote.js';

// Newest first. The proxy only exposes tools, which every listed revision supports unchanged;
// JSON-RPC batches (required by 2025-03-26) are accepted for every revision.
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const FORWARDED_METHODS = new Set(['tools/list', 'tools/call']);

function errorResponse(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

function isRequestId(id) {
  return typeof id === 'string' || typeof id === 'number';
}

function isNotification(message, method) {
  return message?.jsonrpc === '2.0' && message.method === method && message.id === undefined;
}

/**
 * Handles one JSON-RPC message from the stdio client.
 * Returns the response object, or null for notifications. `signal` aborts the forwarded remote call.
 */
export async function handleMessage(message, env = process.env, signal = undefined) {
  const valid =
    message !== null &&
    typeof message === 'object' &&
    !Array.isArray(message) &&
    message.jsonrpc === '2.0' &&
    typeof message.method === 'string' &&
    (message.id === undefined || isRequestId(message.id));
  if (!valid) return errorResponse(isRequestId(message?.id) ? message.id : null, -32600, 'Invalid Request');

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
    return { jsonrpc: '2.0', id, result: await callRemote(method, params, env, signal) };
  } catch (error) {
    if (error instanceof RemoteError) return errorResponse(id, error.code, error.message, error.data);
    return errorResponse(id, -32603, `Internal error: ${error.message}`);
  }
}

/** Serves MCP over newline-delimited JSON-RPC on stdin/stdout until stdin closes. */
export function serveStdio({ input = process.stdin, output = process.stdout, env = process.env } = {}) {
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const write = (response) => output.write(`${JSON.stringify(response)}\n`);
  const inFlight = new Map();

  // A request cancelled by notifications/cancelled is aborted and gets no response.
  async function dispatch(message) {
    if (isNotification(message, 'notifications/cancelled')) inFlight.get(message.params?.requestId)?.abort();
    if (!isRequestId(message?.id)) return handleMessage(message, env);

    const controller = new AbortController();
    inFlight.set(message.id, controller);
    try {
      const response = await handleMessage(message, env, controller.signal);
      return controller.signal.aborted ? null : response;
    } finally {
      if (inFlight.get(message.id) === controller) inFlight.delete(message.id);
    }
  }

  lines.on('line', async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write(errorResponse(null, -32700, 'Parse error'));
      return;
    }
    if (!Array.isArray(message)) {
      const response = await dispatch(message);
      if (response) write(response);
      return;
    }
    if (!message.length) {
      write(errorResponse(null, -32600, 'Invalid Request'));
      return;
    }
    const responses = (await Promise.all(message.map(dispatch))).filter(Boolean);
    if (responses.length) write(responses);
  });
  return lines;
}
