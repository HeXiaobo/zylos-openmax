import assert from 'node:assert/strict';
import test from 'node:test';

import {
  KB_NOT_FOUND, KB_PAGE_CONTENT_TOO_LARGE, KB_HTML_DISABLED, KB_PAGE_BODY_LIMIT_BYTES,
  KB_COMMENTS_DISABLED, KB_COMMENTS_UNSUPPORTED,
  KB_COMMENT_NOT_FOUND, KB_COMMENT_NOT_AUTHOR, KB_COMMENT_AGENT_FORBIDDEN,
  KB_COMMENT_REPLIES_UNSUPPORTED, KB_COMMENT_DELETE_UNCONFIRMED, COMMENT_WRITES,
  kbErrorDetails, kbGoneHint, pageTooLargeError, commentsRouteMissing, deleteUnconfirmedError,
} from './kb-errors.js';

const KB = '55555555-5555-5555-5555-555555555555';
const PARENT = '33333333-3333-3333-3333-333333333333';

// What client.js throws for a cws-core problem: message, status and the parsed body.
function httpError(status, error) {
  return Object.assign(new Error(error?.detail ?? `HTTP ${status}`), { status, body: error ? { error } : undefined });
}

test('KB_NOT_FOUND is reported as a deleted or missing knowledge base, with its id', () => {
  const err = httpError(404, { status: 404, code: KB_NOT_FOUND, detail: 'This knowledge base was deleted, does not exist, or is not visible to you.', meta: { kb_id: KB } });
  const out = kbErrorDetails('kb.page_create', { kbId: 'ignored-param', title: 't' }, err);
  assert.equal(out.code, KB_NOT_FOUND);
  assert.equal(out.kbId, KB, 'meta.kb_id is preferred over the request param');
  assert.equal(out.hint, kbGoneHint(KB));
  assert.match(out.hint, /was deleted, does not exist, or you can no longer access it/);
  assert.match(out.hint, /not "gateway not connected"/);
  assert.match(out.hint, /ask them to restore your access to it, pick or re-create a knowledge base, or update the project's \(or automation's\) knowledge base/);
  assert.match(out.hint, /If only your access is gone, the documents are still in that knowledge base: restoring your access is the fix/);
  assert.match(out.hint, /do not retry the same knowledge base and do not switch to another one on your own/);
  assert.match(out.hint, /In an automation run, say this in the run result: the result is the notification/);
});

test('KB_NOT_FOUND with a parent folder is the knowledge base, not the ambiguous parent hint (current cws-core checked the KB)', () => {
  for (const params of [{ kbId: KB, parentId: PARENT }, { kbId: KB, parentNodeId: PARENT }]) {
    const err = httpError(404, { status: 404, code: KB_NOT_FOUND, detail: 'gone', meta: { kb_id: KB } });
    const out = kbErrorDetails('kb.page_create', params, err);
    assert.deepEqual(out, { code: KB_NOT_FOUND, kbId: KB, hint: kbGoneHint(KB) });
    assert.doesNotMatch(out.hint, /parent folder/);
  }
});

test('KB_NOT_FOUND on any KB command gets the same knowledge base hint', () => {
  const err = httpError(404, { status: 404, code: KB_NOT_FOUND, detail: 'gone', meta: { kb_id: KB } });
  assert.deepEqual(kbErrorDetails('kb.get', { kbId: KB }, err), { code: KB_NOT_FOUND, kbId: KB, hint: kbGoneHint(KB) });
});

test('KB_NOT_FOUND without meta falls back to the kbId the command was given', () => {
  const err = httpError(404, { status: 404, code: KB_NOT_FOUND, detail: 'gone' });
  assert.equal(kbErrorDetails('kb.page_create', { kb_id: KB }, err).kbId, KB);
});

test('a plain 404 from kb.page_create without a parent folder means the knowledge base is gone (older cws-core)', () => {
  const err = httpError(404, { status: 404, code: 'KB_ERROR', detail: 'not found' });
  const out = kbErrorDetails('kb.page_create', { kbId: KB, title: 'Run report' }, err);
  assert.deepEqual(out, { code: 'KB_ERROR', kbId: KB, hint: kbGoneHint(KB) });
});

test('a plain 404 with a parent folder says which two things may be missing and how to tell', () => {
  for (const params of [{ kbId: KB, parentId: PARENT }, { kbId: KB, parentNodeId: PARENT }]) {
    const out = kbErrorDetails('kb.page_create', params, httpError(404, { status: 404, code: 'KB_ERROR', detail: 'not found' }));
    assert.equal(out.kbId, KB);
    assert.match(out.hint, new RegExp(`knowledge base ${KB} was deleted, does not exist or is no longer accessible to you, or the parent folder ${PARENT} no longer exists`));
    assert.match(out.hint, /Run kb\.get with this kbId: if it is also 404, the knowledge base is gone or no longer accessible to you/);
    assert.match(out.hint, /ask them to restore your access to it, pick or re-create a knowledge base/);
    assert.match(out.hint, /if it succeeds, the parent folder is gone/);
    assert.match(out.hint, /not "gateway not connected"/);
  }
});

test('a 404 without a cws-core error body is not reported as a deleted knowledge base (proxy / wrong URL)', () => {
  for (const params of [{ kbId: KB }, { kbId: KB, parentId: PARENT }]) {
    const out = kbErrorDetails('kb.page_create', params, httpError(404));
    assert.equal(out.kbId, KB);
    assert.equal(out.code, undefined);
    assert.notEqual(out.hint, kbGoneHint(KB));
    assert.match(out.hint, /no cws-core error body, so it may come from a proxy or a wrong server URL/);
    assert.match(out.hint, /Run kb\.get with this kbId: if cws-core answers 404 there/);
    assert.match(out.hint, /do not tell the owner the knowledge base was deleted/);
    assert.match(out.hint, /or if it succeeds \(the knowledge base is there\), the 404 did not come from cws-core/);
  }
  const restore = kbErrorDetails('kb.page_restore_trash', { pageId: 'p1' }, httpError(404));
  assert.match(restore.hint, /no cws-core error body/);
  assert.equal(restore.kbId, undefined);
  // The restore output carries no kbId, so the hint must not ask for "this kbId".
  assert.doesNotMatch(restore.hint, /this kbId/);
  assert.match(restore.hint, /Check kb\.pages_trashed \(and kb\.get on the knowledge base the page belonged to, if you know it\)/);
  assert.match(restore.hint, /do not tell the owner the knowledge base was deleted/);
});

test('restoring a page from the trash: 404 may mean its knowledge base was deleted', () => {
  const out = kbErrorDetails('kb.page_restore_trash', { pageId: 'p1' }, httpError(404, { status: 404, code: 'KB_ERROR', detail: 'not found' }));
  assert.equal(out.code, 'KB_ERROR');
  assert.equal(out.kbId, undefined);
  assert.match(out.hint, /the knowledge base it belongs to was deleted or is no longer accessible to you/);
  assert.match(out.hint, /not "gateway not connected"/);
});

test('other failures only gain the code; other commands keep their plain 404', () => {
  assert.deepEqual(kbErrorDetails('kb.page_create', { kbId: KB }, httpError(409, { status: 409, code: 'KB_REVISION_CONFLICT', detail: 'x' })), { code: 'KB_REVISION_CONFLICT' });
  assert.deepEqual(kbErrorDetails('kb.page_create', { kbId: KB }, httpError(403, { status: 403, detail: 'forbidden' })), {});
  assert.deepEqual(kbErrorDetails('kb.page_get', { pageId: 'p1' }, httpError(404, { status: 404, code: 'KB_ERROR', detail: 'not found' })), { code: 'KB_ERROR' });
  assert.deepEqual(kbErrorDetails('kb.page_create', { kbId: KB }, new Error('kbId is required')), {});
});

test('the page body limit is 10 MiB', () => {
  assert.equal(KB_PAGE_BODY_LIMIT_BYTES, 10485760);
});

test('KB_PAGE_CONTENT_TOO_LARGE carries both sizes and the same hint whether cws-core or the CLI refused it', () => {
  const server = httpError(413, { status: 413, code: KB_PAGE_CONTENT_TOO_LARGE, detail: 'too large',
    meta: { limit_bytes: '10485760', actual_bytes: '10485761' } });
  const fromServer = kbErrorDetails('kb.page_create', { kbId: KB }, server);
  const fromCli = kbErrorDetails('kb.page_create', { kbId: KB }, pageTooLargeError(10485761));
  assert.deepEqual(fromServer, fromCli);
  assert.equal(fromServer.code, KB_PAGE_CONTENT_TOO_LARGE);
  assert.equal(fromServer.limitBytes, 10485760);
  assert.equal(fromServer.actualBytes, 10485761);
  assert.equal('kbId' in fromServer, false);
  assert.match(fromServer.hint, /The page body is 10485761 bytes \(UTF-8\) and a knowledge base page holds at most 10485760 bytes \(10 MiB\), so nothing was written/);
  assert.equal(pageTooLargeError(10485761).status, 413);
});

test('KB_PAGE_CONTENT_TOO_LARGE without sizes falls back to the known limit', () => {
  const out = kbErrorDetails('kb.page_content_write', { pageId: 'p1' },
    httpError(413, { status: 413, code: KB_PAGE_CONTENT_TOO_LARGE, detail: 'too large' }));
  assert.equal(out.limitBytes, KB_PAGE_BODY_LIMIT_BYTES);
  assert.equal('actualBytes' in out, false);
  assert.match(out.hint, /^The page body is over the limit: a knowledge base page holds at most 10485760 bytes \(10 MiB\)/);
});

test('KB_HTML_DISABLED gets the switched-off hint on any write', () => {
  for (const command of ['kb.page_create', 'kb.page_content_write']) {
    const out = kbErrorDetails(command, { kbId: KB }, httpError(403, { status: 403, code: KB_HTML_DISABLED, detail: 'off' }));
    assert.equal(out.code, KB_HTML_DISABLED);
    assert.match(out.hint, /HTML pages are not switched on in this workspace/);
    assert.equal('kbId' in out, false);
  }
});

test('a 413 without the KB code gets the request-size hint on page writes only', () => {
  const plain = Object.assign(new Error('413 Request Entity Too Large'), { status: 413, body: '<html>413</html>' });
  assert.match(kbErrorDetails('kb.page_content_write', {}, plain).hint, /refused the request as too large before it checked the page size/);
  assert.deepEqual(kbErrorDetails('kb.upload', {}, plain), {});
});

test('kb.page_comments: a 404 without a code is a server without comments, not a missing page', () => {
  const text = Object.assign(new Error('404 page not found'), { status: 404, body: '404 page not found\n' });
  for (const err of [text, httpError(404), httpError(404, { status: 404, title: 'Not Found' })]) {
    assert.equal(commentsRouteMissing(err), true);
    const out = kbErrorDetails('kb.page_comments', { pageId: 'p1' }, err);
    assert.equal(out.code, KB_COMMENTS_UNSUPPORTED);
    assert.match(out.hint, /^This server does not support page comments yet/);
    assert.match(out.hint, /The page itself is not missing/);
    assert.equal('kbId' in out, false);
  }
  // Other commands keep their own 404 handling.
  assert.deepEqual(kbErrorDetails('kb.page_get', { pageId: 'p1' }, text), {});
});

test('kb.page_comments: a 404 with a code is about the page', () => {
  const err = httpError(404, { status: 404, code: 'KB_ERROR', detail: 'page not found' });
  assert.equal(commentsRouteMissing(err), false);
  assert.deepEqual(kbErrorDetails('kb.page_comments', { pageId: 'p1' }, err), { code: 'KB_ERROR' });
  assert.equal(commentsRouteMissing(httpError(403)), false);
});

test('KB_COMMENTS_DISABLED gets the switched-off hint; another 403 does not', () => {
  const out = kbErrorDetails('kb.page_comments', { pageId: 'p1' }, httpError(403, { status: 403, code: KB_COMMENTS_DISABLED, detail: 'Page comments are not enabled.' }));
  assert.equal(out.code, KB_COMMENTS_DISABLED);
  assert.match(out.hint, /^Page comments are not switched on in this workspace yet, so no comments were read/);
  assert.match(out.hint, /ask them to paste the comments you should look at into the chat/);
  assert.deepEqual(kbErrorDetails('kb.page_comments', { pageId: 'p1' }, httpError(403, { status: 403, code: 'KB_FORBIDDEN', detail: 'no' })), { code: 'KB_FORBIDDEN' });
  assert.deepEqual(kbErrorDetails('kb.page_comments', { pageId: 'p1' }, httpError(403)), {});
});

// OPENM-1798: replying to, editing and deleting page comments.
const WRITES = ['kb.page_comment_reply', 'kb.page_comment_edit', 'kb.page_comment_delete'];

test('comment writes: the set names exactly the three commands', () => {
  assert.deepEqual([...COMMENT_WRITES].sort(), [...WRITES].sort());
});

test('comment writes: a 404 without a code is a server without these routes, not a missing page', () => {
  const text = Object.assign(new Error('404 page not found'), { status: 404, body: '404 page not found\n' });
  for (const command of WRITES) {
    for (const err of [text, httpError(404), httpError(404, { status: 404, title: 'Not Found' })]) {
      const out = kbErrorDetails(command, { pageId: 'p1', commentId: 'c1' }, err);
      assert.equal(out.code, KB_COMMENT_REPLIES_UNSUPPORTED, command);
      assert.match(out.hint, /^This server does not support replying to, editing or deleting page comments yet/);
      assert.match(out.hint, /The page and the comment are not missing/);
    }
  }
  // kb.page_comments keeps its own code for the same answer.
  assert.equal(kbErrorDetails('kb.page_comments', { pageId: 'p1' }, text).code, KB_COMMENTS_UNSUPPORTED);
});

test('comment writes: KB_COMMENT_NOT_FOUND gets a hint per command', () => {
  const err = httpError(404, { status: 404, code: KB_COMMENT_NOT_FOUND, detail: 'This comment does not exist or was deleted.' });
  const reply = kbErrorDetails('kb.page_comment_reply', {}, err);
  assert.equal(reply.code, KB_COMMENT_NOT_FOUND);
  assert.match(reply.hint, /no such top-level comment, so nothing was posted/);
  assert.match(reply.hint, /Replies are one level deep/);
  assert.match(kbErrorDetails('kb.page_comment_edit', {}, err).hint, /no such comment or reply any more .*nothing was changed/);
  assert.match(kbErrorDetails('kb.page_comment_delete', {}, err).hint, /already deleted.*nothing was deleted/);
  // A command that does not write comments gets no comment hint.
  assert.deepEqual(kbErrorDetails('kb.page_get', {}, err), { code: KB_COMMENT_NOT_FOUND });
});

test('comment writes: KB_COMMENT_NOT_AUTHOR and KB_COMMENT_AGENT_FORBIDDEN', () => {
  const notAuthor = kbErrorDetails('kb.page_comment_delete', {}, httpError(403, { status: 403, code: KB_COMMENT_NOT_AUTHOR, detail: 'Only the author can edit or delete this comment.' }));
  assert.equal(notAuthor.code, KB_COMMENT_NOT_AUTHOR);
  assert.match(notAuthor.hint, /^Only its author can edit or delete a comment or reply: you can edit or delete only your own replies/);
  const forbidden = kbErrorDetails('kb.page_comment_reply', {}, httpError(403, { status: 403, code: KB_COMMENT_AGENT_FORBIDDEN, detail: 'Agents cannot post page comments.' }));
  assert.equal(forbidden.code, KB_COMMENT_AGENT_FORBIDDEN);
  assert.match(forbidden.hint, /^Agents cannot start a top-level page comment, so nothing was posted/);
});

test('comment writes: KB_COMMENTS_DISABLED says nothing was posted; the read keeps its wording', () => {
  const err = httpError(403, { status: 403, code: KB_COMMENTS_DISABLED, detail: 'Page comments are not enabled.' });
  for (const command of WRITES) {
    const out = kbErrorDetails(command, {}, err);
    assert.equal(out.code, KB_COMMENTS_DISABLED);
    assert.match(out.hint, /^Page comments are not switched on in this workspace yet, so nothing was posted or changed/);
  }
  assert.match(kbErrorDetails('kb.page_comments', {}, err).hint, /so no comments were read/);
});

test('comment writes: a 422 gets the input hint; a 422 elsewhere does not', () => {
  const err = httpError(422, { status: 422, title: 'Unprocessable Entity', detail: 'validation failed', errors: [{ location: 'body.body', message: 'x' }] });
  for (const command of WRITES) assert.match(kbErrorDetails(command, {}, err).hint, /^The server refused the input \(see errors\)/);
  assert.deepEqual(kbErrorDetails('kb.page_create', { kbId: KB }, err), {});
});

test('comment writes: another 403 or a 404 with another code keeps the server answer only', () => {
  assert.deepEqual(kbErrorDetails('kb.page_comment_edit', {}, httpError(403, { status: 403, code: 'KB_FORBIDDEN', detail: 'no' })), { code: 'KB_FORBIDDEN' });
  assert.deepEqual(kbErrorDetails('kb.page_comment_reply', {}, httpError(404, { status: 404, code: 'KB_ERROR', detail: 'page not found' })), { code: 'KB_ERROR' });
});

test('deleteUnconfirmedError: a local 400 with the CLI code and the ask-first hint', () => {
  const err = deleteUnconfirmedError();
  assert.equal(err.status, 400);
  assert.match(err.message, /Nothing was sent\.$/);
  const out = kbErrorDetails('kb.page_comment_delete', {}, err);
  assert.equal(out.code, KB_COMMENT_DELETE_UNCONFIRMED);
  assert.match(out.hint, /^Ask the person who asked you first, even when they asked for the delete themselves/);
  assert.match(out.hint, /If they do not confirm, delete nothing/);
});
