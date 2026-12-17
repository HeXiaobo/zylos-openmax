import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const flat = path => readFileSync(new URL(path, root), 'utf8').replace(/\s+/g, ' ');

// These check the written guidance for HTML knowledge base pages (format
// choice, 10 MB limit, sandbox, bodyFile, read_url, read back), not whether a
// model follows it.
test('kb-operations.md explains page formats and HTML pages', () => {
  const text = flat('references/kb-operations.md');
  for (const pattern of [
    /### Page formats and HTML pages/,
    /`markdown` \(the default\), `plain_text` or `html`/,
    /\*\*HTML\*\* when the content needs its exact layout, charts or interactivity: reports, dashboards, rich one-off documents/,
    /\*\*Markdown\*\* when people will edit it together, search it and quote from it, or it is ordinary text/,
    /\*\*Size limit: 10 MB per page\*\*, every format: 10 × 1024 × 1024 = 10,485,760 bytes/,
    /413 `KB_PAGE_CONTENT_TOO_LARGE`/,
    /Scripts run, but they cannot call any network API: `fetch`, XHR and WebSocket are blocked/,
    /Nothing external is loaded: no CDN scripts or stylesheets, no external images or fonts\. Inline everything/,
    /images and fonts as `data:` URIs/,
    /pass `bodyFile` \(a path; `-` reads stdin\) instead of `body`/,
    /\*\*Share `read_url`\.\*\* `kb\.page_create` and `kb\.page_content_write` return `read_url`/,
    /`kb\.page_get \{pageId, includeBody: true\}` returns the metadata \(`format`, `current_revision_id`\) plus the body exactly as stored/,
    /pass `saveTo` with a local path instead/,
    /\*\*To send someone a page, use the `read_url` returned by `kb\.page_create` \/ `kb\.page_content_write`\*\*/,
    /`\{kbId, title, parentId\?, format\?, body\? \\\| bodyFile\?, message\?\}`/,
    /`\{pageId, body \\\| bodyFile, message\?, baseRevisionId\?, overwrite\?, autoSave\?\}` \| `PUT \/api\/v1\/pages\/\{page_id\}\/content`/,
    /`\{pageId, includeBody\?, saveTo\?\}`/,
    /Page `format` values: `markdown` \(default\) \/ `plain_text` \/ `html`; fixed at creation/,
  ]) assert.match(text, pattern);
  for (const stale of [
    /`format` values: `markdown` \/ `code` \/ `pdf`/,
    /Edit any page attribute \(title \/ parent \/ content are all allowed\)/,
    /`POST \/api\/v1\/pages\/\{page_id\}\/content`/,
    // HTML pages can always be written since 2026-12-02: cws-core no longer sends KB_HTML_DISABLED.
    /HTML switched off/,
    /KB_HTML_DISABLED/,
  ]) assert.doesNotMatch(text, stale);
  // Sharing a KB with specific members is a separate item, not part of this guidance.
  assert.doesNotMatch(text, /share (?:a|the) (?:KB|knowledge base) with/i);
});

test('SKILL.md points to read_url and the HTML guidance', () => {
  const text = flat('SKILL.md');
  assert.match(text, /for a KB page prefer the returned `read_url`/);
  // Since #868 the Frontend Links section lives in core-operations.md.
  assert.match(flat('references/core-operations.md'), /To send someone a KB page, prefer the `read_url` that `kb\.page_create` \/ `kb\.page_content_write` return/);
  assert.match(text, /publish an HTML report or dashboard \(format, 10 MB limit, sandbox\)/);
});
