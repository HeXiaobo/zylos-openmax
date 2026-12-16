import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const flat = path => readFileSync(new URL(path, root), 'utf8').replace(/\s+/g, ' ');

// These check the written guidance for reading KB page comments, revising a
// page from them and replying to them (outdated, quote, replies, the revise
// flow, reply / edit / delete own, no top-level comment), not whether a model
// follows it.
test('kb-operations.md explains reading page comments and revising a page from them', () => {
  const text = flat('references/kb-operations.md');
  for (const pattern of [
    /Reading the comments people left on a page and revising the page from them \(`kb\.page_comments`/,
    /\| ✅ \| `kb\.page_comments` \| Read the comments people left on a page: top-level comments oldest first, each with its `replies` \(oldest first\) and `reply_count`/,
    /`all: true` reads every page of 200, up to 2000 comments/,
    /`total` \(top-level comments only\)/,
    /\| `\{pageId, cursor\?, limit\?, all\?\}` \| `GET \/api\/v1\/pages\/\{page_id\}\/comments` \|/,
    /### Reading comments and revising a page from them/,
    /These are \*\*page comments\*\*, not Task \/ Issue comments \(those are `comment\.list`\)/,
    /Paging, `limit` and `total` cover \*\*top-level comments only\*\*: `total` is the number of top-level comments on the page \(replies are not counted\)/,
    /\*\*`replies`\*\* is a comment's thread, oldest first; `reply_count` is how many there are/,
    /Each reply has `id`, `comment_id` \(the top-level comment it answers\), `author`, `body`, `created_at` and `edited_at`/,
    /A server without replies prints `replies: \[\]`, `reply_count: 0` and `edited_at: null`/,
    /\*\*`quote`\*\* is the text the reviewer selected when writing the comment/,
    /Both are `null` for a comment on the whole page/,
    /\*\*`outdated: true`\*\* means the comment was written on an earlier revision of the page/,
    /Look for the quoted text in the current body before acting on it/,
    /`left: true` means the author has left the workspace/,
    /`kb\.page_get \{pageId, saveTo: "\/tmp\/page\.html"\}`/,
    /`kb\.page_content_write \{pageId, bodyFile: "\/tmp\/page\.html", baseRevisionId: <current_revision_id from step 2>, message\}`/,
    /Tell the person in the chat what you changed for each comment/,
    /\*\*Agents can reply, but cannot start a comment\*\*: you can reply under a person's comment and edit or delete your own replies, but you cannot start a top-level comment/,
    /403 `KB_COMMENT_AGENT_FORBIDDEN`/,
    /never by writing replies into the page body/,
    /an older server \(for example a test environment\) may answer 403 `KB_COMMENTS_DISABLED` \(comments switched off there\), and the CLI prints a `hint`\. It does not mean the page is missing/,
    /A 404 \*\*without\*\* a `code` on a comment command does not come from the KB service[^.]*: do not report the page or the comment as missing; check the page with `kb\.page_get` first/,
    /ask them to paste the comments you should look at into the chat/,
  ]) assert.match(text, pattern);
  assert.doesNotMatch(text, /Agents cannot post page comments|read-only: Agents cannot post comments/);
});

test('kb-operations.md explains replying, editing and deleting your own replies', () => {
  const text = flat('references/kb-operations.md');
  for (const pattern of [
    /Replying under a person's page comment, editing or deleting your own reply \(`kb\.page_comment_reply` \/ `kb\.page_comment_edit` \/ `kb\.page_comment_delete`; see \[Replying to page comments\]\(#replying-to-page-comments\)\)/,
    /\| ✅ \| `kb\.page_comment_reply` \| Reply under a person's top-level comment \(Agents can reply, but cannot start a top-level comment\)[^|]*\| `\{pageId, commentId, body\}` \| `POST \/api\/v1\/pages\/\{page_id\}\/comments\/\{comment_id\}\/replies` \|/,
    /\| ✅ \| `kb\.page_comment_edit` \| Change the text of your own reply \(or comment\); only its author can[^|]*\| `\{pageId, commentId, body\}` \| `PATCH \/api\/v1\/pages\/\{page_id\}\/comments\/\{comment_id\}` \|/,
    /\| ✅ \| `kb\.page_comment_delete` \| Delete your own reply[^|]*Cannot be undone: ask the person first, then pass `confirm: true` \(without it nothing is sent\)[^|]*\| `\{pageId, commentId, confirm\}` \| `DELETE \/api\/v1\/pages\/\{page_id\}\/comments\/\{comment_id\}` \|/,
    /### Replying to page comments/,
    /\*\*When\*\*: a person asks you to answer the comments on a page \(or one of them\), or you were asked to work through them/,
    /Then reply briefly in the thread/,
    /Do not reply to every comment unprompted/,
    /A reply notifies the people of that thread/,
    /\*\*One level deep\*\*: replies hang under a top-level comment, oldest first, and a reply cannot be answered itself/,
    /`commentId` is always the top-level comment's `id`; to answer someone's reply, reply in its thread \(the reply's `comment_id`\)/,
    /1–8000 characters after trimming \(UTF-16 code units: an emoji counts 2\), no NUL character/,
    /\*\*Editing your own reply\*\*: `kb\.page_comment_edit \{pageId, commentId, body\}`/,
    /Only the author can edit or delete a comment or reply: anyone else's answers 403 `KB_COMMENT_NOT_AUTHOR`/,
    /\*\*Deleting your own reply \(always confirmed\)\*\*: `kb\.page_comment_delete \{pageId, commentId, confirm\}`/,
    /It cannot be undone, so like every irreversible action it is confirmed first, even when the person asked for it/,
    /naming exactly what goes \(quote the reply's text\), with a plain choice card in an OpenMax conversation \(see \[Reply Cards\]\(reply-cards\.md\): act only once `comm\.answered` says the answer is `actionable`\)/,
    /Run the delete with `confirm: true` only after they chose to delete; if they did not, delete nothing/,
    /Without `confirm: true` nothing is sent: the CLI answers 400 with `code: "KB_COMMENT_DELETE_UNCONFIRMED"`/,
    /404 `KB_COMMENT_NOT_FOUND`: the page has no such comment or reply/,
    /403 `KB_COMMENTS_DISABLED` \(only an older server sends it\): comments are switched off there\. It does not mean the page or the comment is missing/,
    /A 404 without a `code`: not from the KB service[^\n]*Do not report the page or the comment as missing; check the page with `kb\.page_get` first/,
  ]) assert.match(text, pattern);
});

test('SKILL.md routes page comments to kb-operations.md', () => {
  // #868: the core keeps a one-line trigger in its index row for kb-operations.md;
  // the routing detail (page comments vs Task comments, replies) lives in that file.
  const text = flat('SKILL.md');
  assert.match(text, /\| `kb-operations\.md` \| [^|]*read, reply to or act on KB page comments \|/);
  assert.doesNotMatch(text, /KB page comments \(read-only\)/);
  const kb = flat('references/kb-operations.md');
  assert.match(kb, /These are \*\*page comments\*\*, not Task \/ Issue comments \(those are `comment\.list`\)/);
});

test('the kb.page_comment* usage lines match the documented input', () => {
  const cli = readFileSync(new URL('src/cli/kb.js', root), 'utf8');
  assert.match(cli, /kb\.page_comments {9}\{pageId, cursor\?, limit\?, all\?\}/);
  assert.match(cli, /kb\.page_comment_reply {4}\{pageId, commentId, body\} {9}# POST \/pages\/\{page_id\}\/comments\/\{comment_id\}\/replies/);
  assert.match(cli, /kb\.page_comment_edit {5}\{pageId, commentId, body\} {9}# PATCH \/pages\/\{page_id\}\/comments\/\{comment_id\}/);
  assert.match(cli, /kb\.page_comment_delete {3}\{pageId, commentId, confirm\} {6}# DELETE \/pages\/\{page_id\}\/comments\/\{comment_id\}/);
  assert.match(cli, /total \(top-level only\)/);
  assert.match(cli, /reply_count, replies \[\{id, comment_id, author, body, created_at, edited_at\}\]/);
  assert.doesNotMatch(cli, /read-only, oldest first/);
});
