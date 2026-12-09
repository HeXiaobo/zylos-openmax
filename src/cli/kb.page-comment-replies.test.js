import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// kb.page_comment_reply / kb.page_comment_edit / kb.page_comment_delete
// (OPENM-1798) against a cws-core stand-in: the request each sends, what it
// prints, the checks made before sending, and how a refusal is reported.

const cliPath = fileURLToPath(new URL('./kb.js', import.meta.url));
const PAGE = '66666666-6666-6666-6666-666666666666';
const COMMENT = '77777777-7777-7777-7777-777777777777';
const REPLY = '88888888-8888-8888-8888-888888888888';
const COMMENT_URL = `/api/v1/pages/${PAGE}/comments/${COMMENT}`;
const REPLY_URL = `/api/v1/pages/${PAGE}/comments/${REPLY}`;

// `respond(req)` returns [status, payload?, contentType?]; a payload of
// undefined answers with no body (a 204).
async function withServer(t, respond) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const sent = { method: req.method, url: req.url, body: text === '' ? undefined : JSON.parse(text), auth: req.headers.authorization };
      requests.push(sent);
      const [status, payload, type] = respond(sent);
      if (payload === undefined) {
        res.writeHead(status);
        res.end();
        return;
      }
      res.writeHead(status, { 'content-type': type || (status < 400 ? 'application/json' : 'application/problem+json') });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-comment-writes-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = (command, params, { rpcLog = false } = {}) => new Promise(resolve => {
    const child = execFile(process.execPath, [cliPath, command, JSON.stringify(params)], {
      env: { ...process.env, HOME: home, COCO_ORG_ID: 'org-test', COCO_API_URL: `http://127.0.0.1:${server.address().port}`,
        COCO_AUTH_TOKEN: 'kb-test-token', COCO_USER_TOKEN: '', COCO_RPC_LOG: rpcLog ? '1' : '0', COCO_RPC_LOG_FILE: '' },
      timeout: 20000,
    }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
    child.stdin.end();
  });
  return { requests, run };
}

function result(stdout) {
  return JSON.parse(stdout.slice(stdout.search(/^\{/m)));
}

function errorPayload(stderr) {
  const lines = stderr.trim().split('\n').filter(line => line.startsWith('{'));
  return JSON.parse(lines[lines.length - 1]);
}

const envelope = data => ({ data, request_id: 'r1', server_time: '2026-12-09T06:00:00Z' });

// cws-core PageCommentReply, as create-page-comment-reply answers it.
const serverReply = (extra = {}) => ({
  id: REPLY, comment_id: COMMENT, page_id: PAGE,
  author: { id: 'm-agent', type: 'agent', name: 'Report Bot', avatar_url: null, left: false, owner_member_id: 'm-owner' },
  body: '已按评论改成同口径，见第 6 版。', created_at: '2026-12-09T06:00:00Z', edited_at: null, ...extra,
});

// cws-core PageCommentEdited, as update-page-comment answers it.
const serverEdited = (extra = {}) => ({
  id: REPLY, comment_id: COMMENT, page_id: PAGE, body: '已改成同口径（第 6 版）。', edited_at: '2026-12-09T06:05:00Z', ...extra,
});

const problem = (status, code, detail, extra = {}) => ({ error: { title: 'x', status, ...(code ? { code } : {}), detail, ...extra }, request_id: 'r1' });

// ---------------------------------------------------------------------------
//  The requests
// ---------------------------------------------------------------------------

test('kb.page_comment_reply posts {body} to .../comments/{comment_id}/replies and prints the reply', async t => {
  const { run, requests } = await withServer(t, () => [201, envelope(serverReply())]);
  const out = await run('kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, body: '  已按评论改成同口径，见第 6 版。\n' }, { rpcLog: true });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(requests.length, 1);
  assert.deepEqual(
    { method: requests[0].method, url: requests[0].url, body: requests[0].body },
    { method: 'POST', url: `${COMMENT_URL}/replies`, body: { body: '已按评论改成同口径，见第 6 版。' } },
    'the text goes trimmed, as the server stores it',
  );
  assert.equal(requests[0].auth, 'Bearer kb-test-token');
  assert.deepEqual(result(out.stdout), serverReply());
  // The reply text stays out of the [rpc] lines, request and answer.
  const rpc = out.stdout.split('\n').filter(line => line.startsWith('[rpc]'));
  assert.equal(rpc.length, 2);
  assert.match(rpc[0], /"body":"\[REDACTED\]"/);
  assert.match(rpc[1], /"body":"\[REDACTED\]"/);
  for (const line of rpc) assert.doesNotMatch(line, /同口径/);
});

test('kb.page_comment_edit patches {body} on .../comments/{id} and prints the edited item', async t => {
  const { run, requests } = await withServer(t, () => [200, envelope(serverEdited())]);
  const out = await run('kb.page_comment_edit', { pageId: PAGE, commentId: REPLY, body: '已改成同口径（第 6 版）。' }, { rpcLog: true });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests.map(r => [r.method, r.url, r.body]), [['PATCH', REPLY_URL, { body: '已改成同口径（第 6 版）。' }]]);
  assert.deepEqual(result(out.stdout), serverEdited());
  for (const line of out.stdout.split('\n').filter(l => l.startsWith('[rpc]'))) assert.doesNotMatch(line, /同口径/);
});

test('kb.page_comment_edit: a top-level comment prints comment_id null; replyId names the reply and wins over commentId', async t => {
  const { run, requests } = await withServer(t, req => [200, envelope(req.url === COMMENT_URL
    ? serverEdited({ id: COMMENT, comment_id: null, edited_at: null })
    : serverEdited())]);
  const top = await run('kb.page_comment_edit', { page_id: PAGE, comment_id: COMMENT, body: 'same text' });
  assert.equal(top.code, 0, top.stderr);
  assert.deepEqual(result(top.stdout), serverEdited({ id: COMMENT, comment_id: null, edited_at: null }));
  const reply = await run('kb.page_comment_edit', { pageId: PAGE, commentId: COMMENT, replyId: REPLY, body: 'fixed' });
  assert.equal(reply.code, 0, reply.stderr);
  assert.deepEqual(requests.map(r => [r.method, r.url]), [['PATCH', COMMENT_URL], ['PATCH', REPLY_URL]]);
});

test('kb.page_comment_delete with confirm: true sends DELETE .../comments/{id} and prints what was deleted', async t => {
  const { run, requests } = await withServer(t, () => [204]);
  const out = await run('kb.page_comment_delete', { pageId: PAGE, commentId: REPLY, confirm: true });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(requests.map(r => [r.method, r.url, r.body]), [['DELETE', REPLY_URL, undefined]]);
  assert.deepEqual(result(out.stdout), { deleted: true, page_id: PAGE, comment_id: REPLY });

  const viaReplyId = await run('kb.page_comment_delete', { page_id: PAGE, reply_id: REPLY, confirm: true });
  assert.equal(viaReplyId.code, 0, viaReplyId.stderr);
  assert.equal(requests[1].url, REPLY_URL);
});

test('ids are sent path-encoded', async t => {
  const { run, requests } = await withServer(t, () => [201, envelope(serverReply())]);
  await run('kb.page_comment_reply', { pageId: 'p 1/x', commentId: 'c?1', body: 'hi' });
  assert.equal(requests[0].url, '/api/v1/pages/p%201%2Fx/comments/c%3F1/replies');
});

// ---------------------------------------------------------------------------
//  The delete confirmation (irreversible actions always confirm)
// ---------------------------------------------------------------------------

test('kb.page_comment_delete without confirm: true sends nothing and says to ask the person first', async t => {
  const { run, requests } = await withServer(t, () => [204]);
  for (const params of [
    { pageId: PAGE, commentId: REPLY },
    { pageId: PAGE, commentId: REPLY, confirm: false },
    { pageId: PAGE, commentId: REPLY, confirm: null },
  ]) {
    const out = await run('kb.page_comment_delete', params);
    assert.equal(out.code, 1, JSON.stringify(params));
    const err = errorPayload(out.stderr);
    assert.equal(err.status, 400);
    assert.equal(err.code, 'KB_COMMENT_DELETE_UNCONFIRMED');
    assert.match(err.error, /cannot be undone, so it needs confirm: true, passed only after the person confirmed this delete\. Nothing was sent\./);
    assert.match(err.hint, /Ask the person who asked you first, even when they asked for the delete themselves/);
    assert.match(err.hint, /quote the reply's text; for a top-level comment, that all its replies go with it/);
    assert.match(err.hint, /Only after they choose to delete, run kb\.page_comment_delete again with the same pageId and commentId and confirm: true/);
  }
  for (const confirm of ['true', 1, 'yes']) {
    const out = await run('kb.page_comment_delete', { pageId: PAGE, commentId: REPLY, confirm });
    assert.deepEqual(errorPayload(out.stderr), { error: 'confirm must be true or false', status: 400 }, JSON.stringify(confirm));
  }
  assert.equal(requests.length, 0);
});

// ---------------------------------------------------------------------------
//  Local checks: bad params send nothing
// ---------------------------------------------------------------------------

test('bad params fail before sending', async t => {
  const { run, requests } = await withServer(t, () => [201, envelope(serverReply())]);
  const cases = [
    ['kb.page_comment_reply', { commentId: COMMENT, body: 'x' }, 'pageId is required'],
    ['kb.page_comment_reply', { pageId: '  ', commentId: COMMENT, body: 'x' }, 'pageId is required'],
    ['kb.page_comment_reply', { pageId: 42, commentId: COMMENT, body: 'x' }, 'pageId is required'],
    ['kb.page_comment_reply', { pageId: PAGE, body: 'x' }, 'commentId is required: the id of the top-level comment to reply to'],
    ['kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, replyId: REPLY, body: 'x' },
      'replies are one level deep: pass the top-level comment\'s id as commentId (for a reply, its comment_id), not replyId'],
    ['kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT }, 'body is required: the text, 1 to 8000 characters'],
    ['kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, body: 12 }, 'body is required: the text, 1 to 8000 characters'],
    ['kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, body: ' \n\t 　﻿ ' }, 'body must not be empty or only whitespace'],
    ['kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, body: 'a\u0000b' }, 'body must not contain a NUL character'],
    ['kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, body: 'x'.repeat(8001) },
      'body is 8001 characters after trimming; the limit is 8000 (UTF-16 code units)'],
    // An emoji is two UTF-16 code units, as the server counts it.
    ['kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, body: '📈'.repeat(4001) },
      'body is 8002 characters after trimming; the limit is 8000 (UTF-16 code units)'],
    ['kb.page_comment_edit', { pageId: PAGE, body: 'x' }, 'commentId is required: the id of your comment or reply (a reply\'s own id)'],
    ['kb.page_comment_edit', { pageId: PAGE, commentId: REPLY, body: '' }, 'body must not be empty or only whitespace'],
    ['kb.page_comment_edit', { commentId: REPLY, body: 'x' }, 'pageId is required'],
    ['kb.page_comment_delete', { pageId: PAGE, confirm: true }, 'commentId is required: the id of your comment or reply (a reply\'s own id)'],
    ['kb.page_comment_delete', { commentId: REPLY, confirm: true }, 'pageId is required'],
  ];
  for (const [command, params, message] of cases) {
    const out = await run(command, params);
    assert.equal(out.code, 1, `${command} ${JSON.stringify(params).slice(0, 80)}`);
    assert.deepEqual(errorPayload(out.stderr), { error: message, status: 400 }, `${command} ${JSON.stringify(params).slice(0, 80)}`);
  }
  assert.equal(requests.length, 0);
});

test('a body of exactly 8000 characters after trimming is sent', async t => {
  const { run, requests } = await withServer(t, () => [201, envelope(serverReply())]);
  const out = await run('kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, body: ` ${'x'.repeat(7998)}📈 ` });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(requests[0].body.body.length, 8000);
});

// ---------------------------------------------------------------------------
//  Refusals from the server
// ---------------------------------------------------------------------------

test('404 KB_COMMENT_NOT_FOUND: reply names the one-level rule; edit / delete say re-read, nothing changed', async t => {
  const { run } = await withServer(t, () => [404, problem(404, 'KB_COMMENT_NOT_FOUND', 'This comment does not exist or was deleted.')]);
  const reply = errorPayload((await run('kb.page_comment_reply', { pageId: PAGE, commentId: REPLY, body: 'x' })).stderr);
  assert.equal(reply.error, 'This comment does not exist or was deleted.');
  assert.equal(reply.status, 404);
  assert.equal(reply.code, 'KB_COMMENT_NOT_FOUND');
  assert.match(reply.hint, /no such top-level comment, so nothing was posted/);
  assert.match(reply.hint, /Replies are one level deep: to answer a reply, reply to its top-level comment \(the reply's comment_id\)/);

  const edit = errorPayload((await run('kb.page_comment_edit', { pageId: PAGE, commentId: REPLY, body: 'x' })).stderr);
  assert.equal(edit.code, 'KB_COMMENT_NOT_FOUND');
  assert.match(edit.hint, /no such comment or reply any more .*so nothing was changed/);
  assert.match(edit.hint, /Read the comments again with kb\.page_comments/);

  const gone = errorPayload((await run('kb.page_comment_delete', { pageId: PAGE, commentId: REPLY, confirm: true })).stderr);
  assert.equal(gone.code, 'KB_COMMENT_NOT_FOUND');
  assert.match(gone.hint, /already deleted.*so nothing was deleted/);
});

test('403 KB_COMMENT_NOT_AUTHOR: only the author can edit or delete; do not retry', async t => {
  const { run } = await withServer(t, () => [403, problem(403, 'KB_COMMENT_NOT_AUTHOR', 'Only the author can edit or delete this comment.')]);
  for (const [command, params] of [
    ['kb.page_comment_edit', { pageId: PAGE, commentId: COMMENT, body: 'x' }],
    ['kb.page_comment_delete', { pageId: PAGE, commentId: COMMENT, confirm: true }],
  ]) {
    const err = errorPayload((await run(command, params)).stderr);
    assert.equal(err.error, 'Only the author can edit or delete this comment.');
    assert.equal(err.status, 403);
    assert.equal(err.code, 'KB_COMMENT_NOT_AUTHOR');
    assert.match(err.hint, /you can edit or delete only your own replies \(author\.id is yours\), so nothing was changed/);
    assert.match(err.hint, /Do not retry/);
  }
});

test('403 KB_COMMENT_AGENT_FORBIDDEN keeps its code and points to replying', async t => {
  const { run } = await withServer(t, () => [403, problem(403, 'KB_COMMENT_AGENT_FORBIDDEN', 'Agents cannot post page comments.')]);
  const err = errorPayload((await run('kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, body: 'x' })).stderr);
  assert.equal(err.code, 'KB_COMMENT_AGENT_FORBIDDEN');
  assert.match(err.hint, /Agents cannot start a top-level page comment, so nothing was posted/);
});

test('403 KB_COMMENTS_DISABLED on a write says comments are off here, nothing was posted', async t => {
  const { run } = await withServer(t, () => [403, problem(403, 'KB_COMMENTS_DISABLED', 'Page comments are not enabled.')]);
  const err = errorPayload((await run('kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, body: 'x' })).stderr);
  assert.equal(err.code, 'KB_COMMENTS_DISABLED');
  assert.match(err.hint, /Page comments are not switched on in this workspace yet, so nothing was posted or changed/);
  assert.match(err.hint, /do not report them as not found and do not retry/);
});

test('422 validation prints the field errors and an input hint', async t => {
  const errors = [{ location: 'body.body', message: 'body must be at most 8000 UTF-16 code units after trimming', value: 8001 }];
  const { run } = await withServer(t, () => [422, problem(422, undefined, 'validation failed', { errors })]);
  const err = errorPayload((await run('kb.page_comment_edit', { pageId: PAGE, commentId: REPLY, body: 'x' })).stderr);
  assert.equal(err.error, 'validation failed');
  assert.equal(err.status, 422);
  assert.deepEqual(err.errors, errors);
  assert.equal(err.code, undefined);
  assert.match(err.hint, /The server refused the input \(see errors\), so nothing was posted or changed/);
});

test('an older server without these routes (404 without a code) is reported as not supported, not as a missing page', async t => {
  for (const [payload, type] of [['404 page not found\n', 'text/plain'], [{ error: { status: 404, title: 'Not Found', detail: 'Not Found' } }]]) {
    const { run } = await withServer(t, () => [404, payload, type]);
    for (const [command, params] of [
      ['kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, body: 'x' }],
      ['kb.page_comment_edit', { pageId: PAGE, commentId: REPLY, body: 'x' }],
      ['kb.page_comment_delete', { pageId: PAGE, commentId: REPLY, confirm: true }],
    ]) {
      const err = errorPayload((await run(command, params)).stderr);
      assert.equal(err.error, 'This server does not support replying to, editing or deleting page comments yet (it has no route for it), so nothing was changed.', command);
      assert.equal(err.status, 404);
      assert.equal(err.code, 'KB_COMMENT_REPLIES_UNSUPPORTED');
      assert.match(err.hint, /The page and the comment are not missing: do not report them as not found and do not retry/);
    }
  }
});

test('a 404 with another code is about the page and keeps the server answer', async t => {
  const { run } = await withServer(t, () => [404, problem(404, 'KB_ERROR', 'page not found')]);
  const err = errorPayload((await run('kb.page_comment_reply', { pageId: PAGE, commentId: COMMENT, body: 'x' })).stderr);
  assert.deepEqual(err, { error: 'page not found', status: 404, code: 'KB_ERROR' });
});
