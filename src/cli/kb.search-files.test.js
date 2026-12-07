import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cliPath = fileURLToPath(new URL('./kb.js', import.meta.url));
const KB = '11111111-1111-1111-1111-111111111111';

// cws-core GET /api/v1/search/files answer (OPENM-1414): a D8 envelope of
// file hits, pagination {limit, offset, has_more} (no total) and truncated.
const hit = (extra = {}) => ({
  node_id: '22222222-2222-2222-2222-222222222222', org_id: 'org-test', kb_id: KB,
  name: 'AD-2026-0412 春季主图.png', path: '/Creatives/AD-2026-0412 春季主图.png', parent_id: '33333333-3333-3333-3333-333333333333',
  artifact_id: 'art-1', file: { mime_type: 'image/png', size_bytes: 52341, width: 1080, height: 1080 },
  creator_type: 'user', creator_id: 'm-1', created_at: '2026-12-01T03:00:00Z', updated_at: '2026-12-02T03:00:00Z', ...extra,
});
const filesBody = (data, pagination = { limit: 20, offset: 0, has_more: false }, truncated = false) => ({
  data, pagination, truncated, request_id: 'r1', server_time: '2026-12-07T00:00:00Z',
});
// GET /api/v1/search/pages keeps its list envelope with total_count.
const pagesBody = data => ({
  data, pagination: { total_count: data.length, limit: 20, offset: 0 }, request_id: 'r1', server_time: '2026-12-07T00:00:00Z',
});

// A cws-core stand-in: records each request; `respond(url)` returns [status, payload].
async function withServer(t, respond = () => [200, filesBody([hit()])]) {
  const requests = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url });
      const [status, payload] = respond(new URL(req.url, 'http://cws-core.test'));
      res.writeHead(status, { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-search-files-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = (params, command = 'kb.search_files') => new Promise(resolve => {
    execFile(process.execPath, [cliPath, command, JSON.stringify(params)], {
      env: { ...process.env, HOME: home, COCO_ORG_ID: 'org-test', COCO_API_URL: `http://127.0.0.1:${server.address().port}`,
        COCO_AUTH_TOKEN: 'kb-test-token', COCO_USER_TOKEN: '', COCO_RPC_LOG: '0', COCO_RPC_LOG_FILE: '' }, timeout: 5000,
    }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
  });
  return { requests, run };
}

function errorPayload(stderr) {
  const lines = stderr.trim().split('\n').filter(line => line.startsWith('{'));
  return JSON.parse(lines[lines.length - 1]);
}

test('kb.search_files sends GET /search/files with query, kb_id, limit and offset', async t => {
  const { run, requests } = await withServer(t);
  const result = await run({ query: 'banner', kbId: KB, limit: 50, offset: 100 });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(requests, [{ method: 'GET', url: `/api/v1/search/files?query=banner&kb_id=${KB}&limit=50&offset=100` }]);
});

test('kb.search_files with only a query sends only query; q / kb_id aliases, numbers and CJK are accepted', async t => {
  const { run, requests } = await withServer(t);
  assert.equal((await run({ query: 'banner' })).code, 0);
  assert.equal((await run({ q: '  春季 主图  ', kb_id: KB })).code, 0);
  assert.equal((await run({ query: 20260412 })).code, 0);
  assert.equal(requests[0].url, '/api/v1/search/files?query=banner');
  const second = new URL(requests[1].url, 'http://cws-core.test');
  assert.equal(second.pathname, '/api/v1/search/files');
  assert.deepEqual([...second.searchParams], [['query', '春季 主图'], ['kb_id', KB]]);
  assert.equal(requests[2].url, '/api/v1/search/files?query=20260412');
});

test('kb.search_files prints the hits, the pagination (has_more, no total) and truncated', async t => {
  const pagination = { limit: 20, offset: 20, has_more: true };
  const { run } = await withServer(t, () => [200, filesBody([hit(), hit({ node_id: 'n-2', name: 'AD-2026-0412.mp4', file: undefined })], pagination)]);
  const result = await run({ query: 'AD-2026-0412', offset: 20 });
  assert.equal(result.code, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(out), ['data', 'pagination', 'truncated']);
  assert.deepEqual(out.pagination, pagination);
  assert.equal(out.truncated, false);
  assert.equal(out.data.length, 2);
  assert.deepEqual(out.data[0], hit());
  assert.equal(out.data[1].node_id, 'n-2');
  assert.equal('file' in out.data[1], false);
});

test('kb.search_files keeps truncated: true (the search stopped early) and prints false when it is absent', async t => {
  let truncated = true;
  const { run } = await withServer(t, () => [200, { ...filesBody([], { limit: 20, offset: 0, has_more: false }, truncated) }]);
  const stopped = await run({ query: 'png' });
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.deepEqual(JSON.parse(stopped.stdout), { data: [], pagination: { limit: 20, offset: 0, has_more: false }, truncated: true });
  truncated = undefined;
  const absent = await run({ query: 'png' });
  assert.equal(absent.code, 0, absent.stderr);
  assert.equal(JSON.parse(absent.stdout).truncated, false);
});

test('kb.search_files refuses an answer without a list of files', async t => {
  const { run } = await withServer(t, () => [200, { data: null, request_id: 'r1', server_time: '2026-12-07T00:00:00Z' }]);
  const result = await run({ query: 'banner' });
  assert.equal(result.code, 1);
  assert.match(errorPayload(result.stderr).error, /unexpected answer from the server to kb\.search_files/);
});

test('kb.search_files without a query is refused before sending', async t => {
  const { run, requests } = await withServer(t);
  for (const params of [{}, { query: '' }, { query: '   ' }, { q: '' }, { query: null }, { query: { name: 'x' } }, { kbId: KB }]) {
    const result = await run(params);
    assert.equal(result.code, 1, JSON.stringify(params));
    const err = errorPayload(result.stderr);
    assert.equal(err.status, 400);
    assert.match(err.error, /^query is required/);
  }
  assert.deepEqual(requests, []);
});

test('kb.search_files passes the server\'s refusal through (status, message, field errors)', async t => {
  const { run } = await withServer(t, () => [422, {
    error: { title: 'Unprocessable Entity', status: 422, detail: 'validation failed', errors: [{ location: 'query.limit', message: 'expected number <= 100' }] },
  }]);
  const result = await run({ query: 'banner', limit: 500 });
  assert.equal(result.code, 1);
  const err = errorPayload(result.stderr);
  assert.equal(err.status, 422);
  assert.equal(err.error, 'validation failed');
  assert.deepEqual(err.errors, [{ location: 'query.limit', message: 'expected number <= 100' }]);
});

test('kb.search still sends GET /search/pages with query, kb_id, limit, offset and sort', async t => {
  const { run, requests } = await withServer(t, () => [200, pagesBody([])]);
  const result = await run({ query: 'minutes', kbId: KB, limit: 5, offset: 10, sort: 'updated_at:desc' }, 'kb.search');
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(requests, [{ method: 'GET', url: `/api/v1/search/pages?query=minutes&kb_id=${KB}&limit=5&offset=10&sort=updated_at%3Adesc` }]);
  assert.deepEqual(JSON.parse(result.stdout), { data: [], pagination: { total_count: 0, limit: 20, offset: 0 } });
});
