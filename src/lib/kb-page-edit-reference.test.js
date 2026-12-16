import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const flat = path => readFileSync(new URL(path, root), 'utf8').replace(/\s+/g, ' ');

// The written guidance for changing KB pages (wsb#1050): read first, write
// with the revision read, what a 409 carries and what to do, and per-block
// HTML edits. It checks the text, not whether a model follows it.
test('kb-operations.md: read the latest version first and write with its revision', () => {
  const text = flat('references/kb-operations.md');
  for (const pattern of [
    /### Changing a page: read first, write with its revision/,
    /\*\*Read the latest version right before you change a page\*\*, even if you read it earlier in the conversation/,
    /\*\*Every content write carries `baseRevisionId`\*\*: the `revision_id` printed with the body you read\. Not `current_revision_id`/,
    /\*\*Without `baseRevisionId`\*\* `kb\.page_content_write` never writes: it is refused before anything is sent \(`baseRevisionId is required`, nothing was written\)/,
    /The CLI does not guess a base from an earlier read/,
    /Always pass the `revision_id` of the read your change is based on/,
    /\*\*`overwrite: true`\*\* writes over the page as it is now[^.]*\. Only when the person explicitly asked you to replace the page's current content as a whole; never to get past a 409/,
    /`currentRevisionId` \(the newer revision\), as far as the server knows `currentRevisionAuthorId`, `currentRevisionAuthorType` \(`user` = a person, `agent`, `system`\) and `currentRevisionCreatedAt`/,
    /Do not send the same body again and do not use `overwrite`/,
    /redo your change on the current text keeping the other person's edit/,
    /ask the person which to keep/,
    /`kb\.page_diff \{pageId, fromRevisionId: <your base>, toRevisionId: <currentRevisionId>\}`/,
  ]) assert.match(text, pattern);
  // The old claims are gone: a write without a base, and a 409 with only the revision id.
  assert.doesNotMatch(text, /Without `baseRevisionId` the write simply becomes the newest revision/);
  assert.doesNotMatch(text, /the server returns 409 \+ the current revision_id/);
  assert.doesNotMatch(text, /takes an optional `baseRevisionId` \(optimistic concurrency\)/);
  // No fallback base from a remembered read (zylos0t, #494 R1).
  assert.doesNotMatch(text, /last_read|last body read|recorded read|[Rr]ecords the read/);
});

test('kb-operations.md: editing blocks of an HTML page in place', () => {
  const text = flat('references/kb-operations.md');
  for (const pattern of [
    /### Editing blocks of an HTML page in place/,
    /\| ✅ \| `kb\.page_html_blocks` \|/,
    /\| `\{pageId, query\?, blocks\?, limit\?, saveTo\?\}` \| `GET \/api\/v1\/pages\/\{page_id\}` \+ `GET \/api\/v1\/pages\/\{page_id\}\/content` \|/,
    /\| ✅ \| `kb\.page_html_edit` \|/,
    /\| `\{pageId, baseRevisionId, edits \\\| editsFile, message\?, overwriteRevisionId\?\}` \| `POST \/api\/v1\/pages\/\{page_id\}\/html-edits` \|/,
    /Only those blocks change; every other byte of the page \(scripts, charts, styles, layout\) stays exactly as it was/,
    /\*\*Take numbers and hashes only from `kb\.page_html_blocks`\*\*, from the same listing as `baseRevisionId`; never count blocks yourself/,
    /Two blocks with the same text \(e\.g\. two "Yes" cells\) have the same hash, so only the number tells them apart/,
    /the server has no call that lists them for an Agent/,
    /409 `KB_PAGE_EDIT_BLOCK_MISMATCH` with `block` and `reason`: `unknown_block`/,
    /`block_locked`: the block holds markup a saved edit would not keep/,
    /400 `KB_PAGE_EDIT_INVALID` with `reason`: `duplicate`/,
    /403 `KB_PAGE_EDIT_FORBIDDEN`/,
    /409 `KB_PAGE_NOT_HTML`/,
    /412 `KB_PAGE_FROZEN`/,
    /`overwriteRevisionId` \(the `currentRevisionId` of the conflict\)[^.]*: use it only when the person told you to discard that newer change/,
    /pass `editsFile` \(`-` reads stdin\) instead of `edits`/,
  ]) assert.match(text, pattern);
});
