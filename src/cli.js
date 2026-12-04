#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { callRemote, RemoteError, VERSION } from './remote.js';
import { serveStdio } from './stdio.js';
import { toCsv } from './csv.js';

// CLI flags are the tool's argument names with dashes; the server validates every value.
export const COMMANDS = {
  search: {
    tool: 'search_places',
    positional: 'q',
    rows: 'places',
    options: { page: 'integer', hl: 'string', ll: 'string', extra: 'boolean' },
  },
  reviews: {
    tool: 'list_reviews',
    positional: 'fid',
    rows: 'reviews',
    options: { cursor: 'string', 'sort-by': 'integer', hl: 'string' },
  },
  photos: {
    tool: 'list_photos',
    positional: 'fid',
    rows: 'photos',
    options: { 'max-results': 'integer' },
  },
};

export const USAGE = `google-maps-scraper-mcp ${VERSION}
Google Maps places, reviews and photos from MapExporter, as an MCP stdio server or a CLI.

Usage:
  google-maps-scraper-mcp [mcp]                Start the MCP stdio server (default)
  google-maps-scraper-mcp tools                Print the tool list (no API key needed)
  google-maps-scraper-mcp search <query>       [--page 1-10] [--hl en] [--ll @lat,lng,zoom] [--extra]
  google-maps-scraper-mcp reviews <fid>        [--cursor <next_cursor>] [--sort-by 1-4] [--hl en]
  google-maps-scraper-mcp photos <fid>         [--max-results 200]

Output (search, reviews, photos):
  --json   Pretty JSON of the full result (default)
  --csv    CSV of places / reviews / photos; other fields go to stderr as JSON

Environment:
  MAPEXPORTER_API_KEY     API key from https://mapexporter.app/dashboard/api/ (required for calls)
  MAPEXPORTER_MCP_URL     Remote MCP endpoint (default https://mapexporter.app/mcp; plain http only for localhost)
  MAPEXPORTER_TIMEOUT_MS  Total time limit per remote request in ms (default 200000)
`;

/** Turns CLI args for a data command into the tool name and its arguments. */
export function buildToolCall(commandName, args) {
  const command = COMMANDS[commandName];
  const parseOptions = { json: { type: 'boolean' }, csv: { type: 'boolean' } };
  for (const [flag, kind] of Object.entries(command.options)) {
    parseOptions[flag] = { type: kind === 'boolean' ? 'boolean' : 'string' };
  }
  const { values, positionals } = parseArgs({ args, options: parseOptions, allowPositionals: true, strict: true });
  if (positionals.length !== 1) {
    throw new UsageError(`${commandName} takes exactly one <${command.positional}> argument`);
  }
  if (values.json && values.csv) throw new UsageError('Use either --json or --csv, not both');

  const toolArguments = { [command.positional]: positionals[0] };
  for (const [flag, kind] of Object.entries(command.options)) {
    if (values[flag] === undefined) continue;
    toolArguments[flag.replaceAll('-', '_')] = kind === 'integer' ? parseInteger(flag, values[flag]) : values[flag];
  }
  return { name: command.tool, arguments: toolArguments, format: values.csv ? 'csv' : 'json' };
}

export class UsageError extends Error {}

function parseInteger(flag, raw) {
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new UsageError(`--${flag} must be an integer, got ${JSON.stringify(raw)}`);
  return Number(raw);
}

function toolResultData(result) {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = result.content?.find((item) => item.type === 'text')?.text ?? '';
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function runDataCommand(commandName, args, { stdout, stderr, env }) {
  const call = buildToolCall(commandName, args);
  const result = await callRemote('tools/call', { name: call.name, arguments: call.arguments }, env);
  const data = toolResultData(result);

  if (result.isError) {
    stderr.write(`${typeof data === 'string' ? data : JSON.stringify(data)}\n`);
    return 1;
  }
  if (call.format === 'json') {
    stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return 0;
  }
  const { [COMMANDS[commandName].rows]: rows = [], ...meta } = data;
  stdout.write(toCsv(rows));
  if (Object.keys(meta).length) stderr.write(`${JSON.stringify(meta)}\n`);
  return 0;
}

/** Runs the CLI and resolves to an exit code; `mcp` keeps the process alive and resolves to null. */
export async function main(argv, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const [command = 'mcp', ...rest] = argv;
  try {
    if (command === 'mcp') {
      serveStdio({ input: stdin, output: stdout, env });
      return null;
    }
    if (command === '--help' || command === '-h' || command === 'help') {
      stdout.write(USAGE);
      return 0;
    }
    if (command === '--version' || command === '-v') {
      stdout.write(`${VERSION}\n`);
      return 0;
    }
    if (command === 'tools') {
      const result = await callRemote('tools/list', undefined, env);
      stdout.write(`${JSON.stringify(result.tools, null, 2)}\n`);
      return 0;
    }
    if (Object.hasOwn(COMMANDS, command)) return await runDataCommand(command, rest, { stdout, stderr, env });
    throw new UsageError(`Unknown command: ${command}`);
  } catch (error) {
    if (error instanceof UsageError || error.code?.startsWith?.('ERR_PARSE_ARGS')) {
      stderr.write(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    if (error instanceof RemoteError) {
      stderr.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const code = await main(process.argv.slice(2));
  if (code !== null) process.exitCode = code;
}
