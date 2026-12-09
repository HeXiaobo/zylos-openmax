import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cliPath = fileURLToPath(new URL('./kb.js', import.meta.url));
const PAGE = '66666666-6666-6666-6666-666666666666';
const COMMENTS_URL = `/api/v1/pages/${PAGE}/comments`;

const UNSUPPORTED_MESSAGE = 'This server does not support page comments yet (it has no page comments route), so no comments were read.';

// A cws-core stand-in: `respond(req, url)` returns [status, payload, contentType?].
async function withServer(t, respond) {
  const requests = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url, 'http://cws-core.test');
      requests.push({ method: req.method, url: req.url });
      const [status, payload, type] = respond(req, url);
      res.writeHead(status, { 'content-type': type || (status < 400 ? 'application/json' : 'application/problem+json') });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-comments-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = (params, { rpcLog = false } = {}) => new Promise(resolve => {
    const child = execFile(process.execPath, [cliPath, 'kb.page_comments', JSON.stringify(params)], {
      env: { ...process.env, HOME: home, COCO_ORG_ID: 'org-test', COCO_API_URL: `http://127.0.0.1:${server.address().port}`,
        COCO_AUTH_TOKEN: 'kb-test-token', COCO_USER_TOKEN: '', COCO_RPC_LOG: rpcLog ? '1' : '0', COCO_RPC_LOG_FILE: '' },
      timeout: 20000, maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
    child.stdin.end();
  });
  return { requests, run };
}

// The CLI prints pretty JSON last; [rpc] lines (when on) come before it.
function result(stdout) {
  return JSON.parse(stdout.slice(stdout.search(/^\{/m)));
}

function errorPayload(stderr) {
  const lines = stderr.trim().split('\n').filter(line => line.startsWith('{'));
  return JSON.parse(lines[lines.length - 1]);
}

const listBody = (data, { current = 5, next = '', total = data.length } = {}) => ({
  data, current_revision_id: current, pagination: { next_cursor: next, total_count: total },
  request_id: 'r1', server_time: '2026-12-02T00:00:00Z',
});

function author(extra = {}) {
  return { id: 'm-1', type: 'user', name: 'Stephanie', avatar_url: 'https://cdn.example/a.png', left: false, owner_member_id: null, ...extra };
}

// cws-core CommentItem (CONTRACT §3).
function serverComment(n, extra = {}) {
  return {
    id: `c-${n}`, page_id: PAGE, revision_id: 5, outdated: false, author: author(),
    body: `comment ${n}`, quote: null, created_at: `2026-12-02T03:${String(n % 60).padStart(2, '0')}:00Z`, ...extra,
  };
}

test('one page: the request carries cursor / limit and every comment comes out in the Agent shape (a server without replies: replies [], reply_count 0, edited_at null)', async t => {
  const quoted = serverComment(1, {
    revision_id: 3, outdated: true, author: author({ id: 'm-2', name: '', avatar_url: null, left: true }),
    body: '这一段数据口径不对',
    quote: { exact: 'Q3 营收同比 +12% 📈', start: 1204, end: 1219, prefix: '季度摘要：', suffix: '，主要来自', snapshot: 'a'.repeat(64) },
  });
  const wholePage = serverComment(2, { body: 'Please add a summary at the top.' });
  const byAgent = serverComment(3, {
    author: author({ id: 'm-3', type: 'agent', name: 'Report Bot', owner_member_id: 'm-1' }),
    quote: { exact: 'churn', start: 10, end: 15, prefix: '', suffix: '' },
  });
  const { run, requests } = await withServer(t, () => [200, listBody([quoted, wholePage, byAgent], { next: 'cur-2', total: 7 })]);
  const out = await run({ pageId: PAGE, cursor: 'cur-1', limit: 3 }, { rpcLog: true });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests, [{ method: 'GET', url: `${COMMENTS_URL}?cursor=cur-1&limit=3` }]);
  assert.deepEqual(result(out.stdout), {
    page_id: PAGE, current_revision_id: 5, total: 7, next_cursor: 'cur-2',
    comments: [
      { id: 'c-1', revision_id: 3, outdated: true, author: { id: 'm-2', type: 'user', name: '', left: true },
        body: '这一段数据口径不对', quote: 'Q3 营收同比 +12% 📈', anchor: { start: 1204, end: 1219 }, created_at: quoted.created_at,
        edited_at: null, reply_count: 0, replies: [] },
      { id: 'c-2', revision_id: 5, outdated: false, author: { id: 'm-1', type: 'user', name: 'Stephanie', left: false },
        body: 'Please add a summary at the top.', quote: null, anchor: null, created_at: wholePage.created_at,
        edited_at: null, reply_count: 0, replies: [] },
      { id: 'c-3', revision_id: 5, outdated: false, author: { id: 'm-3', type: 'agent', name: 'Report Bot', left: false },
        body: 'comment 3', quote: 'churn', anchor: { start: 10, end: 15 }, created_at: byAgent.created_at,
        edited_at: null, reply_count: 0, replies: [] },
    ],
  });
  // No anchor internals for the Agent.
  assert.doesNotMatch(out.stdout.slice(out.stdout.search(/^\{/m)), /prefix|suffix|snapshot|avatar_url|owner_member_id/);
  // The comments stay out of the [rpc] lines; the result prints them once.
  const rpc = out.stdout.split('\n').filter(line => line.startsWith('[rpc]'));
  assert.equal(rpc.length, 2);
  assert.match(rpc[1], /"data":"\[REDACTED\]"/);
  for (const line of rpc) assert.doesNotMatch(line, /数据口径/);
});

// cws-core PageCommentReply (OPENM-1798).
function serverReply(n, commentId, extra = {}) {
  return {
    id: `r-${n}`, comment_id: commentId, page_id: PAGE, author: author(),
    body: `reply ${n}`, created_at: `2026-12-09T04:${String(n % 60).padStart(2, '0')}:00Z`, edited_at: null, ...extra,
  };
}

test('replies: each comment prints edited_at, reply_count and its replies oldest first, in the Agent author shape', async t => {
  const edited = '2026-12-09T05:00:00Z';
  const thread = serverComment(1, {
    body: '这一段数据口径不对', edited_at: edited, reply_count: 3,
    replies: [
      serverReply(1, 'c-1', { body: '已改为同口径，请看第 2 版', author: author({ id: 'm-9', type: 'agent', name: 'Report Bot', owner_member_id: 'm-1' }) }),
      serverReply(2, 'c-1', { body: 'Thanks, looks right now.', edited_at: edited }),
      // A reply without comment_id still names its thread; a left author keeps left true.
      serverReply(3, undefined, { body: 'late note', author: author({ id: 'm-2', name: '', avatar_url: null, left: true }) }),
    ],
  });
  const quiet = serverComment(2, { replies: [], reply_count: 0, edited_at: null });
  const { run } = await withServer(t, () => [200, listBody([thread, quiet], { total: 2 })]);
  const out = await run({ pageId: PAGE }, { rpcLog: true });
  assert.equal(out.code, 0, out.stderr);
  const printed = result(out.stdout);
  assert.equal(printed.total, 2, 'total counts top-level comments only');
  assert.equal(printed.comments.length, 2);
  const [first, second] = printed.comments;
  assert.equal(first.edited_at, edited);
  assert.equal(first.reply_count, 3);
  assert.deepEqual(first.replies, [
    { id: 'r-1', comment_id: 'c-1', author: { id: 'm-9', type: 'agent', name: 'Report Bot', left: false },
      body: '已改为同口径，请看第 2 版', created_at: '2026-12-09T04:01:00Z', edited_at: null },
    { id: 'r-2', comment_id: 'c-1', author: { id: 'm-1', type: 'user', name: 'Stephanie', left: false },
      body: 'Thanks, looks right now.', created_at: '2026-12-09T04:02:00Z', edited_at: edited },
    { id: 'r-3', comment_id: 'c-1', author: { id: 'm-2', type: 'user', name: '', left: true },
      body: 'late note', created_at: '2026-12-09T04:03:00Z', edited_at: null },
  ]);
  assert.deepEqual([second.edited_at, second.reply_count, second.replies], [null, 0, []]);
  // No reply internals (page_id, avatar, owner) for the Agent, and no reply text in the [rpc] lines.
  const printedText = out.stdout.slice(out.stdout.search(/^\{/m));
  assert.doesNotMatch(printedText, /avatar_url|owner_member_id/);
  assert.doesNotMatch(JSON.stringify(first.replies), /page_id/);
  for (const line of out.stdout.split('\n').filter(l => l.startsWith('[rpc]'))) assert.doesNotMatch(line, /同口径|looks right/);
});

test('replies: reply_count is never below the replies printed', async t => {
  const { run } = await withServer(t, () => [200, listBody([serverComment(1, { reply_count: 0, replies: [serverReply(1, 'c-1')] })])]);
  const printed = result((await run({ pageId: PAGE })).stdout);
  assert.equal(printed.comments[0].reply_count, 1);
  assert.equal(printed.comments[0].replies.length, 1);
});

test('without cursor / limit the server defaults apply; the last page has next_cursor ""', async t => {
  const { run, requests } = await withServer(t, () => [200, listBody([serverComment(1)])]);
  const out = await run({ pageId: PAGE });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests.map(r => r.url), [COMMENTS_URL]);
  const printed = result(out.stdout);
  assert.equal(printed.next_cursor, '');
  assert.equal(printed.total, 1);
  assert.equal(printed.comments.length, 1);
});

test('a page without comments prints an empty list', async t => {
  const { run } = await withServer(t, () => [200, listBody([], { current: 2 })]);
  const out = await run({ pageId: PAGE, all: true });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(result(out.stdout), { page_id: PAGE, current_revision_id: 2, total: 0, next_cursor: '', comments: [] });
});

// A paging cws-core over `count` comments: the cursor is the next index;
// `pageMax` is the most it returns per request.
function paging(count, { pageMax = 200, current = () => 5 } = {}) {
  const all = Array.from({ length: count }, (_, i) => serverComment(i));
  return (req, url) => {
    const from = Number(url.searchParams.get('cursor') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 50);
    if (limit > 200) return [422, { error: { status: 422, code: 'VALIDATION_ERROR', detail: 'limit above 200' } }];
    const to = Math.min(count, from + Math.min(limit, pageMax));
    const rev = current(from);
    const data = all.slice(from, to).map(c => ({ ...c, outdated: c.revision_id !== rev }));
    return [200, listBody(data, { current: rev, next: to < count ? String(to) : '', total: count })];
  };
}

test('all: reads pages of 200 until next_cursor is empty, oldest first', async t => {
  const { run, requests } = await withServer(t, paging(450));
  const out = await run({ pageId: PAGE, all: true });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests.map(r => r.url), [
    `${COMMENTS_URL}?limit=200`, `${COMMENTS_URL}?cursor=200&limit=200`, `${COMMENTS_URL}?cursor=400&limit=200`]);
  const printed = result(out.stdout);
  assert.equal(printed.comments.length, 450);
  assert.deepEqual(printed.comments.map(c => c.id), Array.from({ length: 450 }, (_, i) => `c-${i}`));
  assert.equal(printed.total, 450);
  assert.equal(printed.next_cursor, '');
});

test('all: stops at 2000 comments and leaves next_cursor set for the rest', async t => {
  const { run, requests } = await withServer(t, paging(2300));
  const out = await run({ pageId: PAGE, all: true });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(requests.length, 10);
  for (const r of requests) assert.match(r.url, /limit=200$/);
  const printed = result(out.stdout);
  assert.equal(printed.comments.length, 2000);
  assert.equal(printed.comments[1999].id, 'c-1999');
  assert.equal(printed.total, 2300);
  assert.equal(printed.next_cursor, '2000');
});

test('all: the last request asks only for what is left under the cap, so no comment is skipped', async t => {
  // A server that returns at most 150 per request: 13 full pages = 1950, then 50.
  const { run, requests } = await withServer(t, paging(2300, { pageMax: 150 }));
  const out = await run({ pageId: PAGE, all: true, cursor: '0' });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(requests.length, 14);
  assert.equal(requests[13].url, `${COMMENTS_URL}?cursor=1950&limit=50`);
  const printed = result(out.stdout);
  assert.equal(printed.comments.length, 2000);
  assert.equal(printed.next_cursor, '2000');
});

test('all: a page written to while paging marks the earlier comments outdated against the newest revision', async t => {
  // First page answered at revision 5, the second at revision 6.
  const { run } = await withServer(t, paging(300, { current: from => (from === 0 ? 5 : 6) }));
  const printed = result((await run({ pageId: PAGE, all: true })).stdout);
  assert.equal(printed.current_revision_id, 6);
  assert.equal(printed.comments.length, 300);
  // The first 200 came back as current (revision 5 at that time); all 300 are outdated now.
  assert.ok(printed.comments.every(c => c.revision_id === 5 && c.outdated === true));
});

test('all: a server that does not move the cursor on is not followed in a loop', async t => {
  const { run, requests } = await withServer(t, () => [200, listBody([serverComment(1)], { next: 'same', total: 9 })]);
  const out = await run({ pageId: PAGE, all: true, cursor: 'same' });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(requests.length, 1);
  assert.equal(result(out.stdout).next_cursor, 'same');

  const empty = await withServer(t, () => [200, listBody([], { next: 'more', total: 9 })]);
  const stopped = await empty.run({ pageId: PAGE, all: true });
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(empty.requests.length, 1);
});

test('an older server without the comments route (404 without a code) is reported as not supported, not as a missing page', async t => {
  for (const [payload, type] of [['404 page not found\n', 'text/plain'], [{ error: { status: 404, title: 'Not Found', detail: 'Not Found' } }]]) {
    const { run } = await withServer(t, () => [404, payload, type]);
    const out = await run({ pageId: PAGE, all: true });
    assert.equal(out.code, 1);
    const err = errorPayload(out.stderr);
    assert.equal(err.error, UNSUPPORTED_MESSAGE);
    assert.equal(err.status, 404);
    assert.equal(err.code, 'KB_COMMENTS_UNSUPPORTED');
    assert.match(err.hint, /This server does not support page comments yet/);
    assert.match(err.hint, /The page itself is not missing: do not report it as not found and do not retry/);
    assert.match(err.hint, /ask them to paste the comments you should look at into the chat/);
  }
});

test('403 KB_COMMENTS_DISABLED says comments are switched off here, not that the page is missing', async t => {
  const { run } = await withServer(t, () => [403, { error: { title: 'Forbidden', status: 403, code: 'KB_COMMENTS_DISABLED',
    detail: 'Page comments are not enabled.' }, request_id: 'r1' }]);
  const out = await run({ pageId: PAGE });
  assert.equal(out.code, 1);
  const err = errorPayload(out.stderr);
  assert.equal(err.error, 'Page comments are not enabled.');
  assert.equal(err.status, 403);
  assert.equal(err.code, 'KB_COMMENTS_DISABLED');
  assert.match(err.hint, /Page comments are not switched on in this workspace yet, so no comments were read/);
  assert.match(err.hint, /The page itself is not missing/);
});

test('a 404 with a cws-core code is about the page and keeps the server answer', async t => {
  const { run } = await withServer(t, () => [404, { error: { status: 404, code: 'KB_ERROR', detail: 'page not found' }, request_id: 'r1' }]);
  const err = errorPayload((await run({ pageId: PAGE })).stderr);
  assert.deepEqual(err, { error: 'page not found', status: 404, code: 'KB_ERROR' });
});

test('another 403 keeps the server answer without the comments hint', async t => {
  const { run } = await withServer(t, () => [403, { error: { status: 403, code: 'KB_FORBIDDEN', detail: 'You cannot read this page.' }, request_id: 'r1' }]);
  assert.deepEqual(errorPayload((await run({ pageId: PAGE })).stderr), { error: 'You cannot read this page.', status: 403, code: 'KB_FORBIDDEN' });

  const bare = await withServer(t, () => [403, { error: { status: 403, detail: 'forbidden' } }]);
  assert.deepEqual(errorPayload((await bare.run({ pageId: PAGE })).stderr), { error: 'forbidden', status: 403 });
});

test('a failure on a later page fails the whole read', async t => {
  const { run, requests } = await withServer(t, (req, url) => (url.searchParams.get('cursor')
    ? [500, { error: { status: 500, code: 'INTERNAL', detail: 'boom' } }]
    : [200, listBody([serverComment(1)], { next: '1', total: 2 })]));
  const out = await run({ pageId: PAGE, all: true });
  assert.equal(out.code, 1);
  assert.equal(requests.length, 2);
  assert.equal(errorPayload(out.stderr).error, 'boom');
});

test('bad input fails before sending', async t => {
  const { run, requests } = await withServer(t, () => [200, listBody([])]);
  for (const [params, message] of [
    [{}, 'pageId is required'],
    [{ pageId: '  ' }, 'pageId is required'],
    [{ pageId: 42 }, 'pageId is required'],
    [{ pageId: PAGE, limit: 0 }, 'limit must be a whole number from 1 to 200'],
    [{ pageId: PAGE, limit: 201 }, 'limit must be a whole number from 1 to 200'],
    [{ pageId: PAGE, limit: 2.5 }, 'limit must be a whole number from 1 to 200'],
    [{ pageId: PAGE, limit: '50' }, 'limit must be a whole number from 1 to 200'],
    [{ pageId: PAGE, all: true, limit: 100 }, 'pass either limit or all, not both: all reads pages of 200, up to 2000 comments'],
    [{ pageId: PAGE, all: 'true' }, 'all must be true or false'],
    [{ pageId: PAGE, cursor: 7 }, 'cursor must be the next_cursor string from an earlier kb.page_comments'],
  ]) {
    const out = await run(params);
    assert.equal(out.code, 1, JSON.stringify(params));
    assert.deepEqual(errorPayload(out.stderr), { error: message, status: 400 }, JSON.stringify(params));
  }
  assert.equal(requests.length, 0);
});

test('limit 1 and 200 are accepted; page_id works as an alias', async t => {
  const { run, requests } = await withServer(t, () => [200, listBody([])]);
  assert.equal((await run({ pageId: PAGE, limit: 1 })).code, 0);
  assert.equal((await run({ page_id: PAGE, limit: 200 })).code, 0);
  assert.deepEqual(requests.map(r => r.url), [`${COMMENTS_URL}?limit=1`, `${COMMENTS_URL}?limit=200`]);
});
