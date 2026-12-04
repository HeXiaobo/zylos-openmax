import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const flat = path => readFileSync(new URL(path, root), 'utf8').replace(/\s+/g, ' ');

// These check the written guidance for reading KB page comments and revising a
// page from them (outdated, quote, the revise flow, no posting), not whether a
// model follows it.
test('kb-operations.md explains reading page comments and revising a page from them', () => {
  const text = flat('references/kb-operations.md');
  for (const pattern of [
    /Reading the comments people left on a page and revising the page from them \(`kb\.page_comments`/,
    /\| ✅ \| `kb\.page_comments` \| Read the comments people left on a page, oldest first \(read-only: Agents cannot post comments\)/,
    /`all: true` reads every page of 200, up to 2000 comments/,
    /\| `\{pageId, cursor\?, limit\?, all\?\}` \| `GET \/api\/v1\/pages\/\{page_id\}\/comments` \|/,
    /### Reading comments and revising a page from them/,
    /These are \*\*page comments\*\*, not Task \/ Issue comments \(those are `comment\.list`\)/,
    /\*\*`quote`\*\* is the text the reviewer selected when writing the comment/,
    /Both are `null` for a comment on the whole page/,
    /\*\*`outdated: true`\*\* means the comment was written on an earlier revision of the page/,
    /Look for the quoted text in the current body before acting on it/,
    /`left: true` means the author has left the workspace/,
    /`kb\.page_get \{pageId, saveTo: "\/tmp\/page\.html"\}`/,
    /`kb\.page_content_write \{pageId, bodyFile: "\/tmp\/page\.html", baseRevisionId: <current_revision_id from step 2>, message\}`/,
    /Tell the person in the chat what you changed for each comment/,
    /\*\*Agents cannot post page comments\*\* in this version/,
    /never by writing replies into the page body/,
    /404 without an error code, and the CLI prints `code: "KB_COMMENTS_UNSUPPORTED"`/,
    /403 `KB_COMMENTS_DISABLED`\. Neither means the page is missing/,
    /ask them to paste the comments you should look at into the chat/,
  ]) assert.match(text, pattern);
});

test('SKILL.md routes page comments to kb.page_comments', () => {
  const text = flat('SKILL.md');
  assert.match(text, /page comments \(read-only\)/);
  assert.match(text, /someone asks you to look at or act on the comments on a KB page \(`kb\.page_comments`, not Task comments; revise the page and answer in the chat, Agents cannot post comments\)/);
});

test('the kb.page_comments usage line matches the documented input', () => {
  const cli = readFileSync(new URL('src/cli/kb.js', root), 'utf8');
  assert.match(cli, /kb\.page_comments {9}\{pageId, cursor\?, limit\?, all\?\}/);
});
