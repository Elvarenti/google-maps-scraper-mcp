import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildToolCall, main } from '../src/cli.js';
import { toCsv } from '../src/csv.js';
import { startMockRemote, mapExporterLike, collect, TOOLS } from './helpers.js';

function io(env) {
  return { stdout: collect(), stderr: collect(), env };
}

test('CLI flags map one to one onto tool arguments', () => {
  assert.deepEqual(buildToolCall('search', ['coffee in Austin', '--page', '2', '--hl', 'de', '--ll', '@30.26,-97.74,13', '--extra', '--csv']), {
    name: 'search_places',
    arguments: { q: 'coffee in Austin', page: 2, hl: 'de', ll: '@30.26,-97.74,13', extra: true },
    format: 'csv',
  });
  assert.deepEqual(buildToolCall('reviews', ['0xabc:0xdef', '--sort-by', '2', '--cursor', 'next']), {
    name: 'list_reviews',
    arguments: { fid: '0xabc:0xdef', sort_by: 2, cursor: 'next' },
    format: 'json',
  });
  assert.deepEqual(buildToolCall('photos', ['0xabc:0xdef', '--max-results', '20']).arguments, { fid: '0xabc:0xdef', max_results: 20 });
  // Range checks stay on the server; the CLI only guarantees a safe integer.
  assert.equal(buildToolCall('search', ['a', '--page=-1']).arguments.page, -1);
  assert.equal(buildToolCall('search', ['a', '--page', '9007199254740991']).arguments.page, Number.MAX_SAFE_INTEGER);
});

test('usage errors exit 2 without calling the remote', async () => {
  const badIntegers = ['', '0x2', '1.5', '1e3', ' 2', '9007199254740992'].map((value) => ['search', 'a', '--page', value]);
  badIntegers.push(['reviews', 'x', '--sort-by', 'two'], ['photos', 'x', '--max-results=-1.0']);
  for (const args of [['search'], ['search', 'a', 'b'], ['search', 'a', '--json', '--csv'], ['photos', 'x', '--page', '1'], ['nope'], ...badIntegers]) {
    const streams = io({ MAPEXPORTER_MCP_URL: 'http://127.0.0.1:9/mcp' });
    assert.equal(await main(args, streams), 2, args.join(' '));
    assert.match(streams.stderr.text, /Usage:/);
  }
});

test('search prints structured content as JSON', async (t) => {
  const data = { places: [{ name: 'Cafe' }], partial: false, warnings: [] };
  const remote = await startMockRemote(mapExporterLike(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: data })));
  t.after(remote.close);
  const streams = io({ MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_API_KEY: 'maps_x' });

  assert.equal(await main(['search', 'cafe', '--page', '3'], streams), 0);
  assert.deepEqual(JSON.parse(streams.stdout.text), data);
  assert.deepEqual(remote.requests[0].body.params, { name: 'search_places', arguments: { q: 'cafe', page: 3 } });
});

test('reviews --csv writes rows to stdout and the cursor to stderr', async (t) => {
  const data = { reviews: [{ author: 'A', rating: 5 }], next_cursor: 'c2' };
  const remote = await startMockRemote(mapExporterLike(() => ({ content: [{ type: 'text', text: JSON.stringify(data) }] })));
  t.after(remote.close);
  const streams = io({ MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_API_KEY: 'maps_x' });

  assert.equal(await main(['reviews', '0xabc:0xdef', '--csv'], streams), 0);
  assert.equal(streams.stdout.text, 'author,rating\r\nA,5\r\n');
  assert.deepEqual(JSON.parse(streams.stderr.text), { next_cursor: 'c2' });
});

test('tool errors and missing keys exit 1 with the message on stderr', async (t) => {
  const remote = await startMockRemote(
    mapExporterLike(() => ({ isError: true, content: [{ type: 'text', text: '{"code":"MAPS_API_QUOTA_EXHAUSTED","message":"Quota used up"}' }] })),
  );
  t.after(remote.close);

  const failed = io({ MAPEXPORTER_MCP_URL: remote.url, MAPEXPORTER_API_KEY: 'maps_x' });
  assert.equal(await main(['photos', '0xabc:0xdef'], failed), 1);
  assert.match(failed.stderr.text, /MAPS_API_QUOTA_EXHAUSTED/);
  assert.equal(failed.stdout.text, '');

  const anonymous = io({ MAPEXPORTER_MCP_URL: remote.url });
  assert.equal(await main(['search', 'cafe'], anonymous), 1);
  assert.match(anonymous.stderr.text, /MAPEXPORTER_API_KEY is not set/);

  const plainHttp = io({ MAPEXPORTER_MCP_URL: 'http://mapexporter.example/mcp', MAPEXPORTER_API_KEY: 'maps_x' });
  assert.equal(await main(['search', 'cafe'], plainHttp), 1);
  assert.match(plainHttp.stderr.text, /Refusing to send MAPEXPORTER_API_KEY over plain HTTP/);
});

test('tools command lists tools without a key', async (t) => {
  const remote = await startMockRemote(mapExporterLike());
  t.after(remote.close);
  const streams = io({ MAPEXPORTER_MCP_URL: remote.url });

  assert.equal(await main(['tools'], streams), 0);
  assert.deepEqual(JSON.parse(streams.stdout.text), TOOLS);
});

test('CSV quotes, flattens and neutralizes formulas', () => {
  const csv = toCsv([
    { name: 'A, "B"', categories: ['Cafe', 'Bakery'], medias: { facebook: 'https://fb.com/a' } },
    { name: '=HYPERLINK("x")', phone: '+1 512-555-0100', lat: -30.5, note: '-12.5', extra: null },
  ]);
  assert.equal(
    csv,
    [
      'name,categories,medias,phone,lat,note,extra',
      '"A, ""B""",Cafe; Bakery,"{""facebook"":""https://fb.com/a""}",,,,',
      `"'=HYPERLINK(""x"")",,,'+1 512-555-0100,-30.5,-12.5,`,
      '',
    ].join('\r\n'),
  );
  assert.equal(toCsv([]), '');
});

test('CSV neutralizes formulas in joined arrays and JSON cells too', () => {
  const csv = toCsv([
    { phones: ['+1 512-555-0100', '=cmd'], categories: ['-Bar', 'Cafe'], emails: ['@evil.com'], coords: [-30.5], tags: ['\tx'] },
    { phones: ['512'], categories: [], emails: null, coords: [1, 2], tags: '-12.5' },
  ]);
  assert.equal(
    csv,
    [
      'phones,categories,emails,coords,tags',
      `'+1 512-555-0100; =cmd,'-Bar; Cafe,'@evil.com,-30.5,'\tx`,
      '512,,,1; 2,-12.5',
      '',
    ].join('\r\n'),
  );
});
