#!/usr/bin/env node

/**
 * KnowledgeBase CLI — cws-core contract-v5 KB surface.
 *
 * v5 collapsed the KB routes from the old per-org prefix
 * (`/api/v1/orgs/{org_id}/...`) into two flat namespaces:
 *
 *   /api/v1/kbs/{kb_id}/tree/...   tree nodes, folders, files, download
 *   /api/v1/pages/...              pages, content, revisions, trash
 *   /api/v1/kbs[, /{kb_id}, ...]   KB collection + archive/unarchive
 *   /api/v1/search/pages           full-text search (pages)
 *   /api/v1/search/files           file search by name
 *
 * Org scoping is carried by the JWT principal (resolved server-side) and
 * does not appear in the path or as a header. X-Org-Id is no longer used.
 *
 * Most commands therefore require `kbId` instead of `orgId`.
 *
 * Usage:
 *   node src/cli/kb.js <command> '<json-params>'
 *   node src/cli/kb.js kb.search '{"query":"周会纪要","limit":10}'
 */

import fs from 'node:fs';
import path from 'node:path';
import { getForOrg, postForOrg, patchForOrg, putForOrg, delForOrg, apiPath } from '../lib/client.js';
import { resolveDefaultOrgId } from '../lib/config.js';
import { uploadMedia } from './as.js';
import {
  kbErrorDetails, pageTooLargeError, KB_PAGE_BODY_LIMIT_BYTES, deleteUnconfirmedError,
} from '../lib/kb-errors.js';
import { exitAfterFlush } from '../lib/cli-exit.js';
import { findBlocks } from '../lib/kb-html-blocks.js';
import { lastPageRead, recordPageRead } from '../lib/kb-page-reads.js';

const [command, ...rest] = process.argv.slice(2);
const params = rest.length ? JSON.parse(rest.join(' ')) : {};

// Org resolution (mirrors conn.js PR#127). v5 dropped X-Org-Id ("org from JWT
// principal"), so every KB route — kbs, tree nodes, files, pages, search —
// requires an org-scoped JWT; an identity-only token 403s. A bare get()/post()
// would silently fall through to resolveDefaultOrgId(), which returns '' when
// >1 org is enabled and no org is given — producing that opaque 403. Resolve
// the operating org (explicit {org} or the single enabled org) and FAIL FAST
// with an actionable 400 otherwise. Single-org / COCO_ORG_ID unchanged.
function resolveOrgId() {
  return params.org || params.orgId || params.org_id || resolveDefaultOrgId();
}
function requireOrgId() {
  const orgId = resolveOrgId();
  if (!orgId) {
    throw Object.assign(
      new Error('cannot resolve org: multiple orgs enabled and no org given — pass {"org":"<org_id>"} or set COCO_ORG_ID'),
      { status: 400 },
    );
  }
  return orgId;
}

// Org-scoped shadows of the bare verbs: each call carries the operating org's
// JWT. Resolved lazily per call so `help` / usage never require an org.
const get   = (path, query, opts) => getForOrg(requireOrgId(), path, query, opts);
const post  = (path, body, opts)  => postForOrg(requireOrgId(), path, body, opts);
const patch = (path, body, opts)  => patchForOrg(requireOrgId(), path, body, opts);
const put   = (path, body, opts)  => putForOrg(requireOrgId(), path, body, opts);
const del   = (path)              => delForOrg(requireOrgId(), path);

function requireKbId() {
  const id = params.kbId || params.kb_id;
  if (!id) throw new Error('kbId is required');
  return id;
}

// ============================================================================
//  Page bodies (up to 10 MiB: HTML pages with inline images and scripts)
// ============================================================================

// A page body never goes to the [rpc] log lines (stdout and
// COCO_RPC_LOG_FILE): it can be megabytes, and stdout is the Agent's output.
const HIDE_BODY_IN_LOG = { logRedactKeys: ['body'] };

function badParams(message) {
  return Object.assign(new Error(message), { status: 400 });
}

// `bodyFile`: a local file path, or "-" for stdin. A command-line argument
// holds at most 128 KiB on Linux, so a large body (an HTML page) must come
// from a file. The file must be UTF-8; a leading BOM is dropped. An empty
// file (or empty stdin, e.g. a failed command upstream) is refused rather
// than written as an empty revision: clearing a page takes an explicit
// `body: ""`.
function readBodyFile(file, label = 'bodyFile') {
  let bytes;
  try {
    bytes = file === '-' ? fs.readFileSync(0) : fs.readFileSync(path.resolve(file));
  } catch (err) {
    throw badParams(`cannot read ${label} ${file}: ${err.message}`);
  }
  let body;
  try {
    body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw badParams(`${label} ${file} is not UTF-8 text: save it as UTF-8 and try again`);
  }
  if (body === '') {
    throw badParams(label === 'bodyFile'
      ? `bodyFile ${file} is empty, so nothing was sent: check the command that wrote it; to clear a page on purpose, pass body: "" instead`
      : `${label} ${file} is empty, so nothing was sent: check the command that wrote it`);
  }
  return body;
}

// The body of a page write: `body` (or the older `content` shapes) inline, or
// `bodyFile`. Over the page limit it is refused here, before sending.
function pageBody(fallback) {
  const file = params.bodyFile ?? params.body_file;
  const inline = params.body ?? params.content?.body ?? params.content;
  let body;
  if (file !== undefined && file !== null && file !== '') {
    if (inline !== undefined && inline !== null) throw badParams('pass either body or bodyFile, not both');
    body = readBodyFile(String(file));
  } else {
    body = inline ?? fallback;
  }
  if (typeof body === 'string') {
    const bytes = Buffer.byteLength(body, 'utf8');
    if (bytes > KB_PAGE_BODY_LIMIT_BYTES) throw pageTooLargeError(bytes);
  }
  return body;
}

// A page write (content write, revision restore, freeze) answers with the
// revision it stored, body included. Printing it back would put up to 10 MiB
// on stdout: `body_bytes` stands in for it.
function withoutBodyEcho(result) {
  if (!result || typeof result !== 'object' || typeof result.body !== 'string') return result;
  const { body, ...rest } = result;
  return { ...rest, body_bytes: Buffer.byteLength(body, 'utf8') };
}

// `saveTo`: write the raw body to that local file (exact UTF-8, overwritten)
// and print `body_file` / `body_bytes` instead of megabytes of JSON.
function withBodyOutput(result) {
  const saveTo = params.saveTo ?? params.save_to;
  if (!saveTo || !result || typeof result !== 'object') return result;
  const file = path.resolve(String(saveTo));
  const body = typeof result.body === 'string' ? result.body : '';
  try {
    fs.writeFileSync(file, body, 'utf8');
  } catch (err) {
    throw new Error(`read the page but cannot write saveTo ${file}: ${err.message}`);
  }
  const { body: _omit, ...rest } = result;
  return { ...rest, body_file: file, body_bytes: Buffer.byteLength(body, 'utf8') };
}

// kb.search_files: the file-name query is required (an empty one is refused
// here, before sending). `q` is accepted like kb.search's; a number (e.g. a
// creative code) is searched as its digits.
function fileQuery() {
  const raw = params.query || params.q;
  const query = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  if (query === '') throw badParams('query is required: (part of) the file name to look for');
  return query;
}

// The whole envelope: next to `data` and `pagination` ({limit, offset,
// has_more}; there is no total) the answer carries `truncated`, true when the
// search stopped early (more files the caller can see may exist: narrow the
// query or set kbId).
async function searchFiles() {
  const res = await get(apiPath('/search/files'), {
    query:  fileQuery(),
    kb_id:  params.kbId ?? params.kb_id,
    limit:  params.limit,
    offset: params.offset,
  }, { keepEnvelope: true });
  if (!res || typeof res !== 'object' || !Array.isArray(res.data)) {
    throw new Error('unexpected answer from the server to kb.search_files: no list of files');
  }
  return { data: res.data, pagination: res.pagination, truncated: res.truncated === true };
}

const pageContent = (pageId = params.pageId) => get(apiPath(`/pages/${pageId}/content`), undefined, HIDE_BODY_IN_LOG);

// ============================================================================
//  Page comments: read them, reply under one, edit or delete your own.
//  Agents cannot start a top-level comment (403 KB_COMMENT_AGENT_FORBIDDEN).
// ============================================================================

const COMMENTS_PAGE_MAX = 200;   // cws-core's largest page (default 50)
const COMMENTS_ALL_MAX = 2000;   // `all: true` stops after this many

// The whole envelope (its `current_revision_id` sits next to `data`); the
// comments stay out of the [rpc] log lines, the result prints them anyway.
const COMMENTS_READ = { keepEnvelope: true, logRedactKeys: ['data'] };

function commentsParams() {
  const pageId = params.pageId ?? params.page_id;
  const { cursor, limit, all } = params;
  if (typeof pageId !== 'string' || pageId.trim() === '') throw badParams('pageId is required');
  if (cursor !== undefined && cursor !== null && typeof cursor !== 'string') {
    throw badParams('cursor must be the next_cursor string from an earlier kb.page_comments');
  }
  if (all !== undefined && all !== null && typeof all !== 'boolean') throw badParams('all must be true or false');
  if (limit !== undefined && limit !== null) {
    if (all === true) throw badParams('pass either limit or all, not both: all reads pages of 200, up to 2000 comments');
    if (!Number.isInteger(limit) || limit < 1 || limit > COMMENTS_PAGE_MAX) {
      throw badParams(`limit must be a whole number from 1 to ${COMMENTS_PAGE_MAX}`);
    }
  }
  return { pageId, cursor: cursor || undefined, limit: limit ?? undefined, all: all === true };
}

// The author of a comment or reply as the Agent sees it: no avatar, no owner.
function commentAuthor(raw) {
  const author = raw && typeof raw === 'object' ? raw : {};
  return { id: author.id ?? null, type: author.type ?? null, name: author.name ?? '', left: author.left === true };
}

// One reply of a thread: `comment_id` is the top-level comment it answers.
function replyItem(item, commentId) {
  return {
    id: item?.id,
    comment_id: item?.comment_id ?? commentId ?? null,
    author: commentAuthor(item?.author),
    body: item?.body,
    created_at: item?.created_at,
    edited_at: item?.edited_at ?? null,
  };
}

// One comment as the Agent sees it: the selected text as `quote` and its
// position as `anchor` (both null for a comment on the whole page); no
// prefix / suffix / snapshot. `outdated` is the server's, unless the page got
// a new revision while `all` was paging: then it is recomputed against the
// revision printed with the result. `replies` come oldest first, as the server
// lists them; a server without replies prints `replies: []`, `reply_count: 0`
// and `edited_at: null`.
function commentItem(item, pageRevision, currentRevision) {
  const quote = item?.quote && typeof item.quote === 'object' ? item.quote : null;
  const exact = typeof quote?.exact === 'string' && quote.exact !== '' ? quote.exact : null;
  const outdated = typeof item?.outdated === 'boolean' && pageRevision === currentRevision
    ? item.outdated
    : item?.revision_id !== currentRevision;
  const replies = Array.isArray(item?.replies) ? item.replies.map(reply => replyItem(reply, item?.id)) : [];
  const count = Number.isSafeInteger(item?.reply_count) ? item.reply_count : 0;
  return {
    id: item?.id,
    revision_id: item?.revision_id,
    outdated,
    author: commentAuthor(item?.author),
    body: item?.body,
    quote: exact,
    anchor: exact === null ? null : { start: quote.start, end: quote.end },
    created_at: item?.created_at,
    edited_at: item?.edited_at ?? null,
    reply_count: Math.max(count, replies.length),
    replies,
  };
}

// GET /api/v1/pages/{page_id}/comments ?cursor&limit — oldest first. With
// `all`, pages of 200 are read while next_cursor is set, up to 2000 comments
// (next_cursor stays set when more are left).
async function pageComments() {
  const { pageId, cursor, limit, all } = commentsParams();
  const url = apiPath(`/pages/${encodeURIComponent(pageId)}/comments`);
  const pages = [];
  let next = cursor;
  let count = 0;
  for (;;) {
    const sent = next;
    const res = await get(url, { cursor: sent, limit: all ? Math.min(COMMENTS_PAGE_MAX, COMMENTS_ALL_MAX - count) : limit }, COMMENTS_READ);
    if (!res || typeof res !== 'object' || !Array.isArray(res.data)) {
      throw new Error('unexpected answer from the server to kb.page_comments: no list of comments');
    }
    pages.push(res);
    count += res.data.length;
    next = typeof res.pagination?.next_cursor === 'string' ? res.pagination.next_cursor : '';
    // Stop on the last page, at the cap, and on a page that moves nothing on.
    if (!all || !next || count >= COMMENTS_ALL_MAX || res.data.length === 0 || next === sent) break;
  }
  const last = pages[pages.length - 1];
  const current = last.current_revision_id ?? null;
  return {
    page_id: pageId,
    current_revision_id: current,
    total: last.pagination?.total_count ?? null,
    next_cursor: next,
    comments: pages.flatMap(page => page.data.map(item => commentItem(item, page.current_revision_id ?? null, current))),
  };
}

// cws-core's rule for a comment or reply body: 1 to 8000 UTF-16 code units
// (a JS string's length) after trimming like String.prototype.trim, no NUL.
const COMMENT_BODY_MAX = 8000;

function stringParam(...names) {
  for (const name of names) {
    const value = params[name];
    if (value !== undefined && value !== null) return typeof value === 'string' ? value.trim() : '';
  }
  return '';
}

// The page and the comment a reply / edit / delete is about. For an edit or
// delete the target is the comment or reply itself (a reply's own id, also
// accepted as `replyId`); a reply answers a top-level comment only.
function commentTarget(command) {
  const pageId = stringParam('pageId', 'page_id');
  if (pageId === '') throw badParams('pageId is required');
  if (command === 'kb.page_comment_reply') {
    if (stringParam('replyId', 'reply_id') !== '') {
      throw badParams('replies are one level deep: pass the top-level comment\'s id as commentId (for a reply, its comment_id), not replyId');
    }
    const commentId = stringParam('commentId', 'comment_id');
    if (commentId === '') throw badParams('commentId is required: the id of the top-level comment to reply to');
    return { pageId, commentId };
  }
  const commentId = stringParam('replyId', 'reply_id') || stringParam('commentId', 'comment_id');
  if (commentId === '') throw badParams('commentId is required: the id of your comment or reply (a reply\'s own id)');
  return { pageId, commentId };
}

// The text of a reply or an edit, checked like the server does and sent
// trimmed (the server stores it trimmed).
function commentBody() {
  const raw = params.body;
  if (typeof raw !== 'string') throw badParams('body is required: the text, 1 to 8000 characters');
  if (raw.includes('\0')) throw badParams('body must not contain a NUL character');
  const body = raw.trim();
  if (body === '') throw badParams('body must not be empty or only whitespace');
  if (body.length > COMMENT_BODY_MAX) {
    throw badParams(`body is ${body.length} characters after trimming; the limit is ${COMMENT_BODY_MAX} (UTF-16 code units)`);
  }
  return body;
}

function commentUrl({ pageId, commentId }, suffix = '') {
  return apiPath(`/pages/${encodeURIComponent(pageId)}/comments/${encodeURIComponent(commentId)}${suffix}`);
}

// POST /api/v1/pages/{page_id}/comments/{comment_id}/replies {body} → 201 the
// reply. The text stays out of the [rpc] log lines (request and answer).
function pageCommentReply() {
  const target = commentTarget('kb.page_comment_reply');
  const body = commentBody();
  return post(commentUrl(target, '/replies'), { body }, HIDE_BODY_IN_LOG);
}

// PATCH /api/v1/pages/{page_id}/comments/{comment_id} {body} → the comment or
// reply as stored now ({id, comment_id, page_id, body, edited_at}).
function pageCommentEdit() {
  const target = commentTarget('kb.page_comment_edit');
  const body = commentBody();
  return patch(commentUrl(target), { body }, HIDE_BODY_IN_LOG);
}

// DELETE /api/v1/pages/{page_id}/comments/{comment_id} → 204. Irreversible
// (a top-level comment goes with all its replies), so it is sent only with
// `confirm: true`, which the Agent passes after the person confirmed.
async function pageCommentDelete() {
  const target = commentTarget('kb.page_comment_delete');
  const { confirm } = params;
  if (confirm !== undefined && confirm !== null && typeof confirm !== 'boolean') {
    throw badParams('confirm must be true or false');
  }
  if (confirm !== true) throw deleteUnconfirmedError();
  await del(commentUrl(target));
  return { deleted: true, page_id: target.pageId, comment_id: target.commentId };
}

// ============================================================================
//  Page edits: every content write has a base revision, so a person's edit
//  saved after the Agent read the page is refused (409 KB_REVISION_CONFLICT),
//  never overwritten. kb-page-reads.js remembers the revision each body read
//  (and each own write) saw.
// ============================================================================

function requirePageId() {
  const pageId = stringParam('pageId', 'page_id');
  if (pageId === '') throw badParams('pageId is required');
  return pageId;
}

// A revision number given as a number or as its digits; undefined if absent.
function revisionParam(name, ...aliases) {
  let value;
  for (const key of [name, ...aliases]) {
    if (params[key] !== undefined && params[key] !== null) { value = params[key]; break; }
  }
  if (value === undefined) return undefined;
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw badParams(`${name} must be a revision number (a whole number from 1)`);
  }
  return n;
}

function recordRead(pageId, revisionId, via) {
  recordPageRead({ orgId: resolveOrgId(), pageId, revisionId, via });
}

// The body reads record the revision they returned the body of; a read whose
// saveTo failed (withBodyOutput threw) records nothing.
function recordedBodyRead(result, pageId, via) {
  recordRead(pageId, result?.revision_id, via);
  return result;
}

// The page's current revision, read just before a write.
async function currentRevision(pageId) {
  const page = await get(apiPath(`/pages/${pageId}`));
  const current = page?.current_revision_id;
  if (!Number.isSafeInteger(current) || current < 1) {
    throw new Error('cannot tell the page\'s current revision (kb.page_get shows no current_revision_id), so nothing was written: read the page and pass the revision_id you read as baseRevisionId');
  }
  return current;
}

// The base of a content write: `baseRevisionId` as given; else the revision
// this Agent last read (or wrote) of the page. With neither the write is
// refused before anything is sent: basing it on the page's current revision
// would let a draft made from an older read overwrite a newer edit unseen.
// `overwrite: true` skips the last read on purpose and writes over whatever
// the page holds now (still refused if it changes during the write).
async function contentWriteBase(pageId) {
  const overwrite = params.overwrite;
  if (overwrite !== undefined && overwrite !== null && typeof overwrite !== 'boolean') {
    throw badParams('overwrite must be true or false');
  }
  const given = revisionParam('baseRevisionId', 'base_revision_id');
  if (given !== undefined) {
    if (overwrite === true) throw badParams('pass either baseRevisionId or overwrite: true, not both');
    return { id: given, source: 'given' };
  }
  if (overwrite !== true) {
    const last = lastPageRead(requireOrgId(), pageId);
    if (last) return { id: last.revision_id, source: 'last_read', readAt: last.at };
    throw badParams('no base revision: no read of this page is recorded here, so this write could not check whether '
      + 'someone changed the page after you last read it. Nothing was written. Read the page now (kb.page_content, or '
      + 'kb.page_get with saveTo or includeBody), redo your change on that text and pass the revision_id you read as '
      + 'baseRevisionId. Use overwrite: true only when the person asked you to replace the whole page.');
  }
  return { id: await currentRevision(pageId), source: 'overwrite' };
}

const BASE_NOTES = {
  overwrite: 'overwrite: true replaced the page as it was at the time of writing, including any change made after your last read.',
};

// PUT /api/v1/pages/{page_id}/content {body, message?, base_revision_id, auto_save}
async function pageContentWrite() {
  const pageId = requirePageId();
  const body = pageBody(undefined);
  const base = await contentWriteBase(pageId);
  let result;
  try {
    result = await put(apiPath(`/pages/${pageId}/content`), {
      body,
      message:          params.message || params.commitMessage,
      base_revision_id: base.id,
      auto_save:        params.autoSave ?? false,
    }, HIDE_BODY_IN_LOG);
  } catch (err) {
    err.kbBase = base;
    throw err;
  }
  recordRead(pageId, result?.revision_id, 'kb.page_content_write');
  const out = { ...withoutBodyEcho(result), base_revision_id: base.id, base_source: base.source };
  if (BASE_NOTES[base.source]) out.note = BASE_NOTES[base.source];
  return out;
}

// ---------------------------------------------------------------------------
//  HTML pages, block by block (kb.page_html_blocks / kb.page_html_edit)
// ---------------------------------------------------------------------------

const HTML_BLOCKS_LIMIT = 300;
const HTML_BLOCKS_LIMIT_MAX = 5000;
const HTML_EDITS_MAX = 500;
const HTML_EDIT_HTML_MAX = 65536;  // characters (code points), as cws-core counts
const STYLE_KEYS = { fontSize: 'font_size', font_size: 'font_size', color: 'color', textAlign: 'text_align', text_align: 'text_align' };
const STYLE_MAX = { font_size: 32, color: 64, text_align: 16 };

const codePoints = s => [...s].length;

// A CLI refusal shaped like cws-core's answer, so the output carries the same
// code, meta and hint. Nothing was sent.
function kbRefusal(status, code, message, meta) {
  const err = new Error(message);
  err.status = status;
  err.body = { error: { status, code, ...(meta ? { meta } : {}) } };
  return err;
}

function editInvalid(message, reason, block) {
  return kbRefusal(400, 'KB_PAGE_EDIT_INVALID', `${message} Nothing was sent.`, { reason, ...(block !== undefined ? { block: String(block) } : {}) });
}

// &, < and > escaped: the text arrives as text.
const escapeHtml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function htmlEditStyle(raw, label) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw badParams(`${label}: style must be an object {fontSize?, color?, textAlign?}`);
  const style = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = STYLE_KEYS[key];
    if (!name) throw badParams(`${label}: style.${key} is not supported; only fontSize, color and textAlign (an empty string removes the block's own value)`);
    if (typeof value !== 'string') throw badParams(`${label}: style.${key} must be a string`);
    if (codePoints(value) > STYLE_MAX[name]) throw badParams(`${label}: style.${key} is longer than ${STYLE_MAX[name]} characters`);
    style[name] = value;
  }
  return Object.keys(style).length ? style : undefined;
}

// One edit, checked like cws-core checks it ({block, hash, delete?, html?,
// style?}); `text` is plain text, sent escaped as `html`.
function htmlEdit(raw, index) {
  const label = `edits[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badParams(`${label} must be an object {block, hash, delete? | html? | text?, style?}`);
  const block = typeof raw.block === 'string' && /^\d+$/.test(raw.block) ? Number(raw.block) : raw.block;
  if (!Number.isSafeInteger(block) || block < 1) throw badParams(`${label}: block must be a block number (from 1) printed by kb.page_html_blocks`);
  const hash = typeof raw.hash === 'string' ? raw.hash.trim().toLowerCase() : raw.hash;
  if (typeof hash !== 'string' || !/^[0-9a-f]{8}$/.test(hash)) throw badParams(`${label}: hash must be the block's 8-character hash printed by kb.page_html_blocks`);
  if (raw.delete !== undefined && raw.delete !== null && typeof raw.delete !== 'boolean') throw badParams(`${label}: delete must be true or false`);
  if (raw.html !== undefined && raw.html !== null && typeof raw.html !== 'string') throw badParams(`${label}: html must be a string`);
  if (raw.text !== undefined && raw.text !== null && typeof raw.text !== 'string') throw badParams(`${label}: text must be a string`);
  const hasHtml = typeof raw.html === 'string';
  const hasText = typeof raw.text === 'string';
  if (hasHtml && hasText) throw badParams(`${label}: pass either html or text, not both`);
  const html = hasHtml ? raw.html : (hasText ? escapeHtml(raw.text) : undefined);
  if (html !== undefined && codePoints(html) > HTML_EDIT_HTML_MAX) {
    throw badParams(`${label}: the new content is ${codePoints(html)} characters; one block takes at most ${HTML_EDIT_HTML_MAX}`);
  }
  const style = htmlEditStyle(raw.style, label);
  const del = raw.delete === true;
  if (del && (html !== undefined || style)) throw editInvalid(`${label}: delete removes the whole block; it cannot be combined with html, text or style.`, 'delete_and_edit', block);
  if (!del && html === undefined && !style) throw editInvalid(`${label} changes nothing: give html or text (new content), style, or delete: true.`, 'empty', block);
  const edit = { block, hash };
  if (del) edit.delete = true;
  if (html !== undefined) edit.html = html;
  if (style) edit.style = style;
  return edit;
}

// `edits` inline, or `editsFile`: a local UTF-8 JSON file holding the list
// ("-" = stdin), for edits too long for one command-line argument (128 KiB).
function htmlEdits() {
  const file = params.editsFile ?? params.edits_file;
  let raw = params.edits;
  if (file !== undefined && file !== null && file !== '') {
    if (raw !== undefined && raw !== null) throw badParams('pass either edits or editsFile, not both');
    try {
      raw = JSON.parse(readBodyFile(String(file), 'editsFile'));
    } catch (err) {
      if (err.status) throw err;
      throw badParams(`editsFile ${file} is not JSON: ${err.message}`);
    }
  }
  if (!Array.isArray(raw) || raw.length === 0) throw badParams('edits is required: a list of 1 to 500 edits {block, hash, delete? | html? | text?, style?} (inline, or in editsFile)');
  if (raw.length > HTML_EDITS_MAX) throw badParams(`edits holds ${raw.length} edits; at most ${HTML_EDITS_MAX} per call`);
  const edits = raw.map(htmlEdit);
  const seen = new Set();
  for (const edit of edits) {
    if (seen.has(edit.block)) throw editInvalid(`Block ${edit.block} has more than one edit: put all changes of a block in one edit.`, 'duplicate', edit.block);
    seen.add(edit.block);
  }
  return edits;
}

function notHtmlRefusal(format) {
  return kbRefusal(409, 'KB_PAGE_NOT_HTML', `This page's format is ${format}, not html: it has no blocks to edit one by one.`);
}

// GET the page and its current body; the blocks of that revision (cws-core's
// numbering and hashes, src/lib/kb-html-blocks.js). Filter with `query` (part
// of the text, any case) or `blocks` (numbers); `limit` caps the list.
async function pageHtmlBlocks() {
  const pageId = requirePageId();
  const query = params.query ?? params.q;
  if (query !== undefined && query !== null && (typeof query !== 'string' || query.trim() === '')) throw badParams('query must be a non-empty string: part of the block text to look for');
  const wanted = params.blocks;
  if (wanted !== undefined && wanted !== null && (!Array.isArray(wanted) || wanted.some(n => !Number.isSafeInteger(n) || n < 1))) {
    throw badParams('blocks must be a list of block numbers (from 1)');
  }
  const limit = params.limit ?? HTML_BLOCKS_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > HTML_BLOCKS_LIMIT_MAX) throw badParams(`limit must be a whole number from 1 to ${HTML_BLOCKS_LIMIT_MAX}`);
  const [page, content] = await Promise.all([get(apiPath(`/pages/${pageId}`)), pageContent(pageId)]);
  if (typeof page?.format === 'string' && page.format !== 'html') throw notHtmlRefusal(page.format);
  const body = typeof content?.body === 'string' ? content.body : '';
  const all = findBlocks(body);
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : null;
  const picked = new Set(Array.isArray(wanted) ? wanted : []);
  const matching = all.filter(b => (!needle || b.text.toLowerCase().includes(needle)) && (picked.size === 0 || picked.has(b.block)));
  const shown = matching.slice(0, limit).map(b => {
    const item = { block: b.block, tag: b.tag, hash: b.hash, text: b.text };
    if (b.inner.includes('<')) item.html = b.inner;  // inline markup: keep it when you rewrite the block
    return item;
  });
  const out = withBodyOutput({
    page_id: pageId,
    title: page?.title,
    format: page?.format,
    revision_id: content?.revision_id,
    block_count: all.length,
    matched: matching.length,
    truncated: matching.length > shown.length,
    blocks: shown,
    body,
  });
  if (!('body_file' in out)) delete out.body;
  if (all.length === 0) {
    out.note = 'This page has no blocks that can be edited one by one (for example its text is built by scripts, or sits in elements other than '
      + 'paragraphs, headings, list items, table cells and the like). Change it with kb.page_content_write on the full body instead.';
  } else if (out.truncated) {
    out.note = `Only the first ${shown.length} of ${matching.length} blocks are listed: narrow the list with query or blocks, or raise limit.`;
  }
  recordRead(pageId, content?.revision_id, 'kb.page_html_blocks');
  return out;
}

// POST /api/v1/pages/{page_id}/html-edits {base_revision_id, edits,
// message?, overwrite_revision_id?} → the new revision, like a content write.
async function pageHtmlEdit() {
  const pageId = requirePageId();
  const base = revisionParam('baseRevisionId', 'base_revision_id');
  if (base === undefined) {
    throw badParams('baseRevisionId is required: the revision_id printed by kb.page_html_blocks, the revision your block numbers and hashes come from');
  }
  const edits = htmlEdits();
  const overwrite = revisionParam('overwriteRevisionId', 'overwrite_revision_id');
  if (overwrite !== undefined && overwrite <= base) {
    throw kbRefusal(400, 'KB_PAGE_EDIT_INVALID', 'overwriteRevisionId must be above baseRevisionId: the newer revision named in the conflict. Nothing was sent.', { reason: 'overwrite_not_newer' });
  }
  let result;
  try {
    result = await post(apiPath(`/pages/${pageId}/html-edits`), {
      base_revision_id:      base,
      edits,
      message:               params.message || params.commitMessage,
      overwrite_revision_id: overwrite,
    }, { logRedactKeys: ['edits', 'body'] });
  } catch (err) {
    err.kbBase = { id: base, source: 'given' };
    throw err;
  }
  recordRead(pageId, result?.revision_id, 'kb.page_html_edit');
  return { ...withoutBodyEcho(result), base_revision_id: base, edits: edits.length };
}

const COMMANDS = {
  // ============================================================================
  //  KB collection
  // ============================================================================

  // POST /api/v1/kbs/init — initialize the principal org's default KB
  'kb.init': () => post(apiPath('/kbs/init')),

  // GET  /api/v1/kbs   ?limit (default 20, max 100) &offset &status_filter=active|archived
  //   KB names are not unique: when matching a name, page through everything.
  'kb.list': () => get(apiPath('/kbs'), {
    limit:         params.limit,
    offset:        params.offset,
    status_filter: params.statusFilter ?? params.status_filter,
  }),

  // POST /api/v1/kbs   body {name, visibility, description?, icon?}
  //   visibility: "open" | "closed" | "private"  (required by cws-core)
  //   slug is NOT accepted by cws-core — server derives it from name.
  'kb.create': () => post(apiPath('/kbs'), {
    name:        params.name,
    visibility:  params.visibility || 'closed',
    description: params.description,
    icon:        params.icon,
  }),

  // GET    /api/v1/kbs/{kb_id}
  // PATCH  /api/v1/kbs/{kb_id}    body {name?, description?, set_description?,
  //                                      visibility?, icon?, set_icon?}
  // DELETE /api/v1/kbs/{kb_id}
  'kb.get':    () => get(apiPath(`/kbs/${requireKbId()}`)),
  'kb.update': () => patch(apiPath(`/kbs/${requireKbId()}`), {
    name:            params.name,
    description:     params.description,
    set_description: params.setDescription,
    visibility:      params.visibility,
    icon:            params.icon,
    set_icon:        params.setIcon,
  }),
  'kb.delete': () => del(apiPath(`/kbs/${requireKbId()}`)),

  // POST /api/v1/kbs/{kb_id}/archive | /unarchive
  'kb.archive':   () => post(apiPath(`/kbs/${requireKbId()}/archive`)),
  'kb.unarchive': () => post(apiPath(`/kbs/${requireKbId()}/unarchive`)),

  // ============================================================================
  //  Directory tree (kb-scoped)
  // ============================================================================

  // GET /api/v1/kbs/{kb_id}/tree/roots
  'kb.tree_roots': () => get(apiPath(`/kbs/${requireKbId()}/tree/roots`)),

  // POST /api/v1/kbs/{kb_id}/tree/folders   body {parent_id?, name}
  'kb.folder_create': () => post(apiPath(`/kbs/${requireKbId()}/tree/folders`), {
    parent_id: params.parentId,
    name:      params.name || params.title,
  }),

  // POST /api/v1/kbs/{kb_id}/tree/files   body {parent_id?, name, artifact_id}
  // Use after uploadMedia() returns an artifact_id to register the file in the tree.
  'kb.file_create': () => post(apiPath(`/kbs/${requireKbId()}/tree/files`), {
    parent_id:   params.parentId,
    name:        params.name,
    artifact_id: params.artifactId,
  }),

  // GET /api/v1/kbs/{kb_id}/tree/nodes/{node_id}
  'kb.node_get': () => get(
    apiPath(`/kbs/${requireKbId()}/tree/nodes/${params.nodeId}`),
  ),

  // GET /api/v1/kbs/{kb_id}/tree/nodes/{node_id}/breadcrumb
  'kb.node_breadcrumb': () => get(
    apiPath(`/kbs/${requireKbId()}/tree/nodes/${params.nodeId}/breadcrumb`),
  ),

  // GET /api/v1/kbs/{kb_id}/tree/nodes/{node_id}/children
  'kb.node_children': () => get(
    apiPath(`/kbs/${requireKbId()}/tree/nodes/${params.parentId || params.nodeId}/children`),
  ),

  // POST /api/v1/kbs/{kb_id}/tree/nodes/{node_id}/move   body {parent_id?}
  // Accept `parentId` (canonical) or `newParentId` (common-mistake alias —
  // earlier specs / call-sites used it; passing only `newParentId` would
  // otherwise silently no-op since the server treats missing parent_id as
  // "keep current parent", surfaced during Smoke 5 on 2026-06-05).
  'kb.node_move': () => post(
    apiPath(`/kbs/${requireKbId()}/tree/nodes/${params.nodeId}/move`),
    { parent_id: params.parentId ?? params.newParentId },
  ),

  // PATCH /api/v1/kbs/{kb_id}/tree/nodes/{node_id}/rename   body {name}
  'kb.node_rename': () => patch(
    apiPath(`/kbs/${requireKbId()}/tree/nodes/${params.nodeId}/rename`),
    { name: params.name || params.title },
  ),

  // DELETE /api/v1/kbs/{kb_id}/tree/nodes/{node_id}
  'kb.node_delete': () => del(
    apiPath(`/kbs/${requireKbId()}/tree/nodes/${params.nodeId}`),
  ),

  // GET /api/v1/kbs/{kb_id}/tree/nodes/{node_id}/preview
  'kb.file_preview': () => get(
    apiPath(`/kbs/${requireKbId()}/tree/nodes/${params.nodeId}/preview`),
  ),

  // GET /api/v1/kbs/{kb_id}/tree/nodes/{node_id}/download   ?inline=true
  'kb.file_download': () => get(
    apiPath(`/kbs/${requireKbId()}/tree/nodes/${params.nodeId}/download`),
    { inline: params.inline },
  ),

  // POST /api/v1/kbs/{kb_id}/tree/files/batch-download   body {node_ids, inline?}
  'kb.file_batch_download': () => post(
    apiPath(`/kbs/${requireKbId()}/tree/files/batch-download`),
    { node_ids: params.nodeIds, inline: params.inline },
  ),

  // ============================================================================
  //  Pages (flat — no kb_id in path; resolved by page_id)
  // ============================================================================

  // GET /api/v1/pages   ?cursor=&limit=&offset=
  'kb.pages': () => get(apiPath('/pages'), {
    cursor: params.cursor,
    limit:  params.limit,
    offset: params.offset,
  }),

  // POST /api/v1/kbs/{kb_id}/pages
  //     body {title, format, body, parent_id?, message?}
  //     format: "markdown" | "plain_text" | "html" (validated by cws-core)
  //     → page metadata + node_id + read_url (the page's reading link)
  // The body comes inline (`body`) or from `bodyFile` (path, "-" = stdin).
  // Accept `parentId` (canonical) or `parentNodeId` (common-mistake alias —
  // callers naturally reach for "node id" since the parent is a tree node;
  // passing only `parentNodeId` would otherwise silently land the page at
  // the KB root, surfaced during Smoke 5 round 1 on 2026-06-05).
  // The new page's revision is recorded as read: a later write without
  // baseRevisionId is based on it.
  'kb.page_create': async () => {
    const page = await post(apiPath(`/kbs/${requireKbId()}/pages`), {
      title:     params.title,
      format:    params.format || 'markdown',
      body:      pageBody(''),
      parent_id: params.parentId ?? params.parentNodeId,
      message:   params.message || params.commitMessage,
    }, HIDE_BODY_IN_LOG);
    if (typeof page?.id === 'string') recordRead(page.id, page.current_revision_id, 'kb.page_create');
    return page;
  },

  // GET /api/v1/pages/{page_id}   — metadata (format, title, current_revision_id)
  // includeBody / saveTo: also GET /pages/{page_id}/content and add the
  // current body exactly as stored (`body`, or `body_file` with saveTo) and
  // the `revision_id` it belongs to (recorded as this page's last read; a
  // metadata-only read records nothing).
  'kb.page_get': async () => {
    if (!params.includeBody && !params.saveTo && !params.save_to) {
      return get(apiPath(`/pages/${params.pageId}`));
    }
    const [page, content] = await Promise.all([get(apiPath(`/pages/${params.pageId}`)), pageContent()]);
    return recordedBodyRead(withBodyOutput({ ...page, revision_id: content?.revision_id, body: content?.body }), params.pageId, 'kb.page_get');
  },

  // PATCH /api/v1/pages/{page_id}   body {title?, path?}
  'kb.page_update': () => patch(apiPath(`/pages/${params.pageId}`), {
    title: params.title,
    path:  params.path,
  }),

  // DELETE /api/v1/pages/{page_id}   — permanent delete (use kb.page_trash for soft)
  'kb.page_delete': () => del(apiPath(`/pages/${params.pageId}`)),

  // GET /api/v1/pages/{page_id}/content   — saveTo writes the body to a file;
  //     its revision_id is recorded as this page's last read
  'kb.page_content': async () => recordedBodyRead(withBodyOutput(await pageContent()), params.pageId, 'kb.page_content'),

  // PUT /api/v1/pages/{page_id}/content
  //     body {body, message?, base_revision_id, auto_save?}
  //     → the new revision + read_url. The body just written is not echoed
  //       back (it can be 10 MiB): `body_bytes` stands in for it.
  // The body comes inline (`body`) or from `bodyFile` (path, "-" = stdin).
  // Always sent with a base revision: baseRevisionId, else the last recorded
  // read of the page, else refused before sending (overwrite: true writes over
  // the current revision on purpose); printed as base_revision_id / base_source.
  'kb.page_content_write': pageContentWrite,

  // GET /api/v1/pages/{page_id} + /content → the editable blocks of an HTML
  //     page's current revision [{block, tag, hash, text, html?}] and that
  //     revision_id (the base for kb.page_html_edit)
  'kb.page_html_blocks': pageHtmlBlocks,

  // POST /api/v1/pages/{page_id}/html-edits
  //     body {base_revision_id, edits[{block, hash, delete?, html?, style?}],
  //           message?, overwrite_revision_id?}
  //     → the new revision, printed like kb.page_content_write
  'kb.page_html_edit': pageHtmlEdit,

  // POST /api/v1/pages/{page_id}/trash
  'kb.page_trash': () => post(apiPath(`/pages/${params.pageId}/trash`)),

  // POST /api/v1/pages/{page_id}/restore
  'kb.page_restore_trash': () => post(apiPath(`/pages/${params.pageId}/restore`)),

  // POST /api/v1/pages/{page_id}/freeze   → the frozen revision; its body is
  //     hidden in the [rpc] log and printed as `body_bytes`
  'kb.page_freeze': async () => withoutBodyEcho(await post(
    apiPath(`/pages/${params.pageId}/freeze`), undefined, HIDE_BODY_IN_LOG,
  )),

  // GET /api/v1/pages/{page_id}/references
  'kb.page_references': () => get(apiPath(`/pages/${params.pageId}/references`)),

  // GET /api/v1/pages/trashed   — list all trashed pages
  'kb.pages_trashed': () => get(apiPath('/pages/trashed'), {
    limit:  params.limit,
    offset: params.offset,
  }),

  // GET  /api/v1/pages/{page_id}/revisions
  // GET  /api/v1/pages/{page_id}/revisions/{revision_id}
  // GET  /api/v1/pages/{page_id}/revisions/diff   ?from_revision=&to_revision=
  //   NOTE: server expects `from_revision` / `to_revision` WITHOUT the
  //   `_id` suffix (verified 2026-06-05 — earlier CLI sent
  //   `from_revision_id` / `to_revision_id` which 422'd as missing
  //   required query parameter, Smoke 6 #14 root blocker).
  // POST /api/v1/pages/{page_id}/revisions/{revision_id}/restore
  'kb.page_revisions': () => get(apiPath(`/pages/${params.pageId}/revisions`), {
    limit:  params.limit,
    offset: params.offset,
  }),
  'kb.page_revision': async () => withBodyOutput(await get(
    apiPath(`/pages/${params.pageId}/revisions/${params.revisionId}`), undefined, HIDE_BODY_IN_LOG,
  )),
  'kb.page_diff': () => get(apiPath(`/pages/${params.pageId}/revisions/diff`), {
    from_revision: params.fromRevisionId ?? params.fromRevision,
    to_revision:   params.toRevisionId   ?? params.toRevision,
  }),
  // restore → the new revision; its body is hidden in the [rpc] log and
  // printed as `body_bytes`, like kb.page_content_write
  'kb.page_restore': async () => withoutBodyEcho(await post(
    apiPath(`/pages/${params.pageId}/revisions/${params.revisionId}/restore`), undefined, HIDE_BODY_IN_LOG,
  )),

  // GET /api/v1/pages/{page_id}/comments   ?cursor=&limit= (1-200, default 50)
  //     → {page_id, current_revision_id, total, next_cursor, comments}
  //     Top-level comments, each with its replies (oldest first); `total`
  //     counts top-level comments only. `all: true` reads every page of 200,
  //     up to 2000 comments.
  'kb.page_comments': pageComments,

  // POST   /api/v1/pages/{page_id}/comments/{comment_id}/replies  body {body}
  // PATCH  /api/v1/pages/{page_id}/comments/{comment_id}          body {body}
  // DELETE /api/v1/pages/{page_id}/comments/{comment_id}          (needs confirm: true)
  //     Reply under a top-level comment; edit or delete your own comment or
  //     reply. Agents cannot start a top-level comment.
  'kb.page_comment_reply':  pageCommentReply,
  'kb.page_comment_edit':   pageCommentEdit,
  'kb.page_comment_delete': pageCommentDelete,

  // ============================================================================
  //  Search (KB pages and files)
  // ============================================================================

  // GET /api/v1/search/pages   ?query=&kb_id=&limit=&offset=&sort=
  'kb.search': () => get(apiPath('/search/pages'), {
    query:  params.query || params.q,
    kb_id:  params.kbId,
    limit:  params.limit,
    offset: params.offset,
    sort:   params.sort,
  }),

  // GET /api/v1/search/files   ?query=&kb_id=&limit=&offset=
  //     File nodes whose name contains the query (case-insensitive), only
  //     those the caller sees in the KB tree; kb_id narrows to one KB.
  //     → {data: [{node_id, kb_id, name, path, file?, ...}],
  //        pagination: {limit, offset, has_more}, truncated}
  'kb.search_files': searchFiles,

  // ============================================================================
  //  File attachment to KB — uploadMedia(KB mode) returns the tree node
  // ============================================================================

  // Convenience: uploads a local file into a KB folder. Internally calls
  // uploadMedia() in KB mode (no conversationId) which posts to
  //   POST /api/v1/uploads/prepare  → PUT bytes  → POST /uploads/finalize
  // and returns the resulting tree node.
  'kb.upload': () => {
    if (!params.filePath) throw new Error('filePath is required');
    return uploadMedia(params.filePath, {
      parentId:    params.parentId,
      mimeType:    params.contentType,
      filename:    params.filename,
      orgId:       requireOrgId(),
    });
  },
};

function printUsage() {
  console.log(`KB CLI — cws-core KB surface (contract-v5)

Usage: node src/cli/kb.js <command> '<json-params>'

KB collection
  kb.init                  {}                                # POST /kbs/init
  kb.list                  {limit?, offset?, statusFilter?}  # GET  /kbs   statusFilter=active|archived; limit max 100
  kb.create                {name, visibility?, description?, icon?}    # POST /kbs   visibility=open|closed|private (default closed)
  kb.get                   {kbId}                            # GET  /kbs/{kb_id}
  kb.update                {kbId, name?, description?, setDescription?, visibility?, icon?, setIcon?}    # PATCH /kbs/{kb_id}
  kb.delete                {kbId}                            # DELETE /kbs/{kb_id}
  kb.archive               {kbId}                            # POST /kbs/{kb_id}/archive
  kb.unarchive             {kbId}                            # POST /kbs/{kb_id}/unarchive

Directory tree (kb-scoped)
  kb.tree_roots            {kbId}
  kb.folder_create         {kbId, name, parentId?}
  kb.file_create           {kbId, name, artifactId, parentId?}
  kb.node_get              {kbId, nodeId}
  kb.node_breadcrumb       {kbId, nodeId}
  kb.node_children         {kbId, parentId|nodeId}
  kb.node_move             {kbId, nodeId, parentId?}         # POST .../move
  kb.node_rename           {kbId, nodeId, name}              # PATCH .../rename
  kb.node_delete           {kbId, nodeId}
  kb.file_preview          {kbId, nodeId}
  kb.file_download         {kbId, nodeId, inline?}
  kb.file_batch_download   {kbId, nodeIds, inline?}

Pages (flat)
  kb.pages                 {cursor?, limit?, offset?}
  kb.page_create           {kbId, title, format?, body?|bodyFile?, parentId?, message?}    # POST /kbs/{kb_id}/pages   format=markdown|plain_text|html (default markdown); → node_id, read_url
  kb.page_get              {pageId, includeBody?, saveTo?}   # metadata (format, current_revision_id); includeBody adds body + revision_id; saveTo writes the body to a file
  kb.page_update           {pageId, title?, path?}
  kb.page_delete           {pageId}                          # permanent
  kb.page_trash            {pageId}                          # soft
  kb.page_restore_trash    {pageId}                          # un-trash
  kb.page_freeze           {pageId}
  kb.page_content          {pageId, saveTo?}
  kb.page_content_write    {pageId, body|bodyFile, message?, baseRevisionId?, overwrite?, autoSave?}  # PUT; → revision_id, body_bytes, read_url,
                           # base_revision_id, base_source. Always written with a base revision: baseRevisionId (the revision_id you read),
                           # else your last body read of the page here (base_source last_read), else refused (nothing sent: read first);
                           # overwrite=true: on purpose over the page as it is now. 409 KB_REVISION_CONFLICT: someone saved since: re-read, redo, write again
  kb.page_html_blocks      {pageId, query?, blocks?, limit?, saveTo?}  # HTML page: editable blocks of the current revision
                           # → revision_id, block_count, matched, truncated, blocks [{block, tag, hash, text, html? (inner HTML when it has markup)}];
                           # query = part of the text (any case), blocks = numbers, limit 1-5000 (default 300); saveTo writes the body to a file
  kb.page_html_edit        {pageId, baseRevisionId, edits|editsFile, message?, overwriteRevisionId?}  # POST /pages/{page_id}/html-edits; edit blocks in place
                           # edits (1-500): [{block, hash, delete?: true | html?: "<inner html>" | text?: "plain text", style?: {fontSize?, color?, textAlign?}}]
                           # editsFile: a local JSON file with that list ("-" = stdin) for long edits
                           # baseRevisionId = revision_id from kb.page_html_blocks; → revision_id, body_bytes, read_url
                           # 409 KB_PAGE_EDIT_BLOCK_MISMATCH (meta.reason unknown_block | block_changed | block_locked): re-read the blocks
  kb.page_references       {pageId}
  kb.pages_trashed         {limit?, offset?}
  kb.page_revisions        {pageId, limit?, offset?}
  kb.page_revision         {pageId, revisionId, saveTo?}
  kb.page_diff             {pageId, fromRevisionId|fromRevision, toRevisionId|toRevision}  # server query: from_revision / to_revision (no _id suffix)
  kb.page_restore          {pageId, revisionId}              # restore a revision
  kb.page_comments         {pageId, cursor?, limit?, all?}   # GET /pages/{page_id}/comments, top-level comments oldest first; limit 1-200 (default 50);
                           # all=true reads every page of 200, up to 2000 comments; → current_revision_id, total (top-level only), next_cursor,
                           # comments [{id, revision_id, outdated, author{id,type,name,left}, body, quote, anchor, created_at, edited_at,
                           #   reply_count, replies [{id, comment_id, author, body, created_at, edited_at}] (oldest first)}]
  kb.page_comment_reply    {pageId, commentId, body}         # POST /pages/{page_id}/comments/{comment_id}/replies; commentId = a top-level comment's id;
                           # body 1-8000 characters after trimming; → the reply. Agents cannot start a top-level comment
  kb.page_comment_edit     {pageId, commentId, body}         # PATCH /pages/{page_id}/comments/{comment_id}; only your own comment or reply (a reply's own id);
                           # → {id, comment_id, page_id, body, edited_at}
  kb.page_comment_delete   {pageId, commentId, confirm}      # DELETE /pages/{page_id}/comments/{comment_id}; only your own; cannot be undone (a top-level
                           # comment goes with its replies): confirm=true only after the person confirmed, else nothing is sent

Search
  kb.search                {query, kbId?, limit?, offset?, sort?}    # GET /search/pages   page full text (Meilisearch)
  kb.search_files          {query, kbId?, limit?, offset?}           # GET /search/files   files by name (case-insensitive); limit 1-100 (default 20), offset 0-1000
                           # → {data: [{node_id, kb_id, name, path, file?, ...}], pagination: {limit, offset, has_more}, truncated}
                           #   no total: has_more → next page at offset + limit; truncated → narrow the query or set kbId
                           #   use node_id + kb_id with kb.file_download / kb.file_preview / kb.node_get

File attachment (uploads to KB tree)
  kb.upload                {filePath, parentId?, contentType?, filename?}
                           # POST /uploads/prepare + PUT bytes + POST /uploads/finalize
                           # → tree node containing the artifact

Page bodies
  bodyFile                 local UTF-8 file with the body ("-" = stdin); use it for HTML and anything
                           long (one argument holds at most 128 KiB). Not together with body.
  saveTo                   write the body read back to this local file; prints body_file + body_bytes
  Limit                    10 MiB (10485760 bytes, UTF-8) per page, every format: larger bodies are
                           refused before sending (413 KB_PAGE_CONTENT_TOO_LARGE)

Environment:
  COCO_API_URL       cws-core base URL
  COCO_API_PREFIX    Path prefix override (default: /api/v1)
`);
}

async function main() {
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printUsage();
    return exitAfterFlush(0);
  }
  const handler = COMMANDS[command];
  if (!handler) {
    console.error(`Unknown command: ${command}`);
    printUsage();
    return exitAfterFlush(1);
  }
  try {
    const result = await handler();
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    const payload = { error: err.message };
    if (err.status) payload.status = err.status;
    const fieldErrors = err.body?.error?.errors;
    if (Array.isArray(fieldErrors) && fieldErrors.length > 0) payload.errors = fieldErrors;
    // code / kbId / hint: a page write into a deleted or unknown knowledge
    // base (404 KB_NOT_FOUND) is reported as such, never as "gateway not
    // connected".
    Object.assign(payload, kbErrorDetails(command, params, err));
    console.error(JSON.stringify(payload));
    return exitAfterFlush(1);
  }
}

main();
