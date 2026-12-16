/**
 * Extra fields for a failed KB CLI command, so an Agent reads a page write
 * into a deleted or unknown knowledge base for what it is.
 *
 * Since cws-kb !290, creating a page in a knowledge base that does not exist
 * or was deleted (trashed) is refused with NotFound; a knowledge base the
 * caller can no longer see (e.g. access revoked) answers the same. cws-core
 * answers it on `kb.page_create` as 404 `KB_NOT_FOUND` with `meta.kb_id`. It is
 * an answer about the knowledge base, never "gateway not connected": the Agent
 * must stop writing there and ask the owner to restore its access, pick or
 * re-create a knowledge base, or update the project's / automation's knowledge
 * base. A 404 without a cws-core error body is not that answer (it can be a
 * proxy or a wrong base URL), so it only gets a hint to check with kb.get.
 *
 * A page body over the per-page limit (413 `KB_PAGE_CONTENT_TOO_LARGE`, meta
 * `limit_bytes` / `actual_bytes`), an HTML page while the workspace has HTML
 * pages switched off (403 `KB_HTML_DISABLED`) and a page write refused as too
 * large before cws-core checked the page (a 413 without that code: a lower
 * transport cap or a proxy) each get a hint too.
 *
 * Reading page comments (`kb.page_comments`) on an older server with comments
 * switched off answers 403 `KB_COMMENTS_DISABLED` (current servers no longer
 * send it; the handling stays for older test environments), which gets a hint
 * that the comments cannot be shown there yet; it is not "page not found". A
 * 404 from cws-core is about the page itself.
 *
 * Replying to a comment, editing or deleting one (`kb.page_comment_reply` /
 * `_edit` / `_delete`) adds: 404 `KB_COMMENT_NOT_FOUND` (the comment or reply
 * is not on the page, or a reply was named where a top-level comment is
 * needed), 403 `KB_COMMENT_NOT_AUTHOR` (only the author may edit or delete),
 * 403 `KB_COMMENT_AGENT_FORBIDDEN` (an Agent cannot start a top-level
 * comment) and a 422 on the input. A delete without `confirm: true` is refused
 * before sending with the CLI's own code `KB_COMMENT_DELETE_UNCONFIRMED`
 * (deleteUnconfirmedError).
 *
 * Page edits (wsb#1050): a content write whose base revision is no longer
 * the page's current one answers 409 `KB_REVISION_CONFLICT` with
 * `meta.current_revision_id` and, as far as known, who saved it and when
 * (`meta.current_revision_author_id` / `_author_type` / `_created_at`). The
 * hint says to re-read and redo the change on the current text, never to
 * write the stale draft over it. A per-block HTML edit (`kb.page_html_edit`)
 * adds 409 `KB_PAGE_EDIT_BLOCK_MISMATCH` (`meta.block`, `meta.reason`
 * unknown_block / block_changed / block_locked), 400 `KB_PAGE_EDIT_INVALID`
 * (`meta.reason` duplicate / empty / delete_and_edit / invalid_style /
 * overwrite_not_newer), 403 `KB_PAGE_EDIT_FORBIDDEN` and 409
 * `KB_PAGE_NOT_HTML`; a frozen page answers 412 `KB_PAGE_FROZEN`.
 *
 * Returned fields (all optional, added next to `error` / `status`):
 *   code        — cws-core's stable error code, when the response carried one
 *   kbId        — the knowledge base the write was aimed at
 *   limitBytes  — the page body limit (413 KB_PAGE_CONTENT_TOO_LARGE)
 *   actualBytes — the refused body's size (413 KB_PAGE_CONTENT_TOO_LARGE)
 *   currentRevisionId, currentRevisionAuthorId, currentRevisionAuthorType,
 *   currentRevisionCreatedAt — the newer revision (409 KB_REVISION_CONFLICT)
 *   baseRevisionId, baseSource — the base the refused write was sent with
 *   block, reason — the refused edit (KB_PAGE_EDIT_BLOCK_MISMATCH / _INVALID)
 *   hint        — what the error means and what to do
 */

export const KB_NOT_FOUND = 'KB_NOT_FOUND';
export const KB_PAGE_CONTENT_TOO_LARGE = 'KB_PAGE_CONTENT_TOO_LARGE';
export const KB_HTML_DISABLED = 'KB_HTML_DISABLED';
export const KB_COMMENTS_DISABLED = 'KB_COMMENTS_DISABLED';
export const KB_COMMENT_NOT_FOUND = 'KB_COMMENT_NOT_FOUND';
export const KB_COMMENT_NOT_AUTHOR = 'KB_COMMENT_NOT_AUTHOR';
export const KB_COMMENT_AGENT_FORBIDDEN = 'KB_COMMENT_AGENT_FORBIDDEN';
export const KB_REVISION_CONFLICT = 'KB_REVISION_CONFLICT';
export const KB_PAGE_EDIT_BLOCK_MISMATCH = 'KB_PAGE_EDIT_BLOCK_MISMATCH';
export const KB_PAGE_EDIT_INVALID = 'KB_PAGE_EDIT_INVALID';
export const KB_PAGE_EDIT_FORBIDDEN = 'KB_PAGE_EDIT_FORBIDDEN';
export const KB_PAGE_NOT_HTML = 'KB_PAGE_NOT_HTML';
export const KB_PAGE_FROZEN = 'KB_PAGE_FROZEN';
// Not a cws-core code: the CLI's name for a delete refused before sending
// because it was not confirmed.
export const KB_COMMENT_DELETE_UNCONFIRMED = 'KB_COMMENT_DELETE_UNCONFIRMED';

// The commands that write page comments (an Agent never starts a top-level one).
export const COMMENT_WRITES = new Set(['kb.page_comment_reply', 'kb.page_comment_edit', 'kb.page_comment_delete']);

// Page body limit, every format: 10 MiB counted as UTF-8 bytes of the body.
export const KB_PAGE_BODY_LIMIT_BYTES = 10 * 1024 * 1024;

const PAGE_WRITES = new Set(['kb.page_create', 'kb.page_content_write', 'kb.page_html_edit']);

const OWNER_OPTIONS = 'ask them to restore your access to it, pick or re-create a knowledge base, or update the project\'s (or automation\'s) knowledge base';
const RUN_RESULT = 'In an automation run, say this in the run result: the result is the notification, do not send a separate message.';

export function kbGoneHint(kbId) {
  const which = kbId ? `Knowledge base ${kbId}` : 'The knowledge base';
  return `${which} was deleted, does not exist, or you can no longer access it, so nothing was written. `
    + 'This is not "gateway not connected" or a temporary outage: do not retry the same knowledge base and do not switch to another one on your own. '
    + `Tell the owner the knowledge base was deleted, does not exist or is no longer accessible to you, and ${OWNER_OPTIONS}. `
    + 'If only your access is gone, the documents are still in that knowledge base: restoring your access is the fix, not a new knowledge base. '
    + RUN_RESULT;
}

function parentHint(kbId, parentId) {
  const which = kbId ? `knowledge base ${kbId}` : 'the knowledge base';
  return `Not found: either ${which} was deleted, does not exist or is no longer accessible to you, or the parent folder ${parentId} no longer exists. `
    + 'This is not "gateway not connected". Run kb.get with this kbId: if it is also 404, the knowledge base is gone or no longer accessible to you '
    + `(tell the owner and ${OWNER_OPTIONS}; do not retry it or switch to another one on your own); `
    + 'if it succeeds, the parent folder is gone: re-read the tree and use an existing folder.';
}

const RESTORE_HINT = 'Not found: the page is no longer in the trash, or the knowledge base it belongs to was deleted or is no longer accessible to you '
  + '(a page cannot be restored into a deleted knowledge base). This is not "gateway not connected". '
  + 'Check kb.pages_trashed; if the knowledge base was deleted or you lost access to it, tell the owner instead of retrying.';

const NO_ENVELOPE = 'Not found, but the response had no cws-core error body, so it may come from a proxy or a wrong server URL rather than from cws-core. ';
const NOT_CORE = 'if that also fails without a cws-core error body, or if it succeeds (the knowledge base is there), the 404 did not come from cws-core: '
  + 'report a connection or configuration problem instead, do not retry in a loop, and do not tell the owner the knowledge base was deleted.';

function noEnvelopeHint(kbId) {
  const which = kbId ? `knowledge base ${kbId}` : 'the knowledge base';
  return NO_ENVELOPE
    + `Run kb.get with this kbId: if cws-core answers 404 there, ${which} was deleted, does not exist or is no longer accessible to you (tell the owner and ${OWNER_OPTIONS}); `
    + NOT_CORE;
}

const RESTORE_NO_ENVELOPE_HINT = NO_ENVELOPE
  + 'Check kb.pages_trashed (and kb.get on the knowledge base the page belonged to, if you know it): if cws-core answers there, act on its answer; '
  + NOT_CORE;

function str(value) {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

// cws-core's `meta` values are strings; accept numbers too.
function count(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function mib(bytes) {
  const n = bytes / (1024 * 1024);
  return `${Number.isInteger(n) ? n : n.toFixed(1)} MiB`;
}

function pageTooLargeHint(limitBytes, actualBytes) {
  const size = actualBytes !== undefined ? `The page body is ${actualBytes} bytes (UTF-8) and` : 'The page body is over the limit:';
  return `${size} a knowledge base page holds at most ${limitBytes} bytes (${mib(limitBytes)}), so nothing was written. `
    + 'Do not retry the same body. Make the page smaller (compress or downscale inline images, drop unused data, scripts or styles, minify) '
    + 'or split it into several pages, then write again.';
}

// Thrown before sending when the body is already over the limit; shaped like
// cws-core's answer so the output (and the hint) is the same either way.
export function pageTooLargeError(actualBytes, limitBytes = KB_PAGE_BODY_LIMIT_BYTES) {
  const err = new Error(`Page body is ${actualBytes} bytes (UTF-8); the limit is ${limitBytes} bytes (${mib(limitBytes)}) per page. Nothing was sent.`);
  err.status = 413;
  err.body = { error: { status: 413, code: KB_PAGE_CONTENT_TOO_LARGE,
    meta: { limit_bytes: String(limitBytes), actual_bytes: String(actualBytes) } } };
  return err;
}

const HTML_DISABLED_HINT = 'HTML pages are not switched on in this workspace, so nothing was written (existing HTML pages can still be read). '
  + 'Do not retry as HTML. Tell the person HTML pages are not available here yet; if they agree, publish the content as Markdown instead '
  + '(exact layout, charts and scripts do not carry over).';

const TRANSPORT_TOO_LARGE_HINT = 'The server refused the request as too large before it checked the page size '
  + '(its request size limit is below the 10 MiB page limit: a server without HTML page support, or a proxy). Nothing was written. '
  + 'Do not retry the same body: make the page smaller or split it, and tell the owner if a page of this size should fit.';

const COMMENTS_NOT_AVAILABLE = 'The page itself is not missing: do not report it as not found and do not retry. '
  + 'Tell the person you cannot read the page\'s comments here yet and ask them to paste the comments you should look at into the chat.';

const COMMENTS_DISABLED_HINT = 'Page comments are not switched on in this workspace yet, so no comments were read. ' + COMMENTS_NOT_AVAILABLE;

const COMMENT_WRITE_NOT_AVAILABLE = 'The page and the comment are not missing: do not report them as not found and do not retry. '
  + 'Answer the person in the chat instead.';

const COMMENTS_DISABLED_WRITE_HINT = 'Page comments are not switched on in this workspace yet, so nothing was posted or changed. ' + COMMENT_WRITE_NOT_AVAILABLE;

const REPLY_NOT_FOUND_HINT = 'This page has no such top-level comment, so nothing was posted: it was deleted (with its replies), never existed, belongs to another page, or the id is a reply\'s. '
  + 'Replies are one level deep: to answer a reply, reply to its top-level comment (the reply\'s comment_id). '
  + 'Read the comments again with kb.page_comments and use a comment\'s id; if the comment is gone, tell the person instead of retrying.';

const EDIT_NOT_FOUND_HINT = 'This page has no such comment or reply any more (deleted, never existed, or another page\'s), so nothing was changed. '
  + 'Read the comments again with kb.page_comments and use the id printed there; if it is gone, tell the person instead of retrying.';

const DELETE_NOT_FOUND_HINT = 'This page has no such comment or reply (already deleted, never existed, or another page\'s), so nothing was deleted. '
  + 'Read the comments again with kb.page_comments: if it is no longer listed, it is already gone; tell the person so instead of retrying.';

const NOT_AUTHOR_HINT = 'Only its author can edit or delete a comment or reply: you can edit or delete only your own replies (author.id is yours), so nothing was changed. '
  + 'Do not retry. If the person wants someone else\'s comment changed or removed, tell them only its author can do that.';

const AGENT_FORBIDDEN_HINT = 'Agents cannot start a top-level page comment, so nothing was posted. '
  + 'Reply under an existing comment with kb.page_comment_reply, or answer in the chat.';

const COMMENT_INPUT_HINT = 'The server refused the input (see errors), so nothing was posted or changed: the text must be 1 to 8000 characters after trimming '
  + '(counted as UTF-16 code units) with no NUL character, and pageId / commentId must be ids printed by kb.page_comments. Fix the input and send again.';

const DELETE_UNCONFIRMED_HINT = 'Ask the person who asked you first, even when they asked for the delete themselves: say exactly what goes (quote the reply\'s text; '
  + 'for a top-level comment, that all its replies go with it), with a plain choice card in an OpenMax conversation or an explicit question elsewhere, and end the turn. '
  + 'Only after they choose to delete, run kb.page_comment_delete again with the same pageId and commentId and confirm: true. If they do not confirm, delete nothing. '
  + 'To correct your reply, kb.page_comment_edit is usually enough.';

// A delete without `confirm: true`, refused before sending; shaped like a
// cws-core answer so the output carries `code` and `hint` the same way.
export function deleteUnconfirmedError() {
  const err = new Error('Deleting a page comment or reply cannot be undone, so it needs confirm: true, passed only after the person confirmed this delete. Nothing was sent.');
  err.status = 400;
  err.body = { error: { status: 400, code: KB_COMMENT_DELETE_UNCONFIRMED } };
  return err;
}

// ---------------------------------------------------------------------------
// Page edits
// ---------------------------------------------------------------------------

const AUTHOR_TYPES = { user: 'a person', agent: 'an Agent (it can be you, in another conversation)', system: 'the system' };

function conflictHint(command, { current, authorType, createdAt, base }) {
  const who = AUTHOR_TYPES[authorType] ?? 'someone';
  const saved = current !== undefined
    ? `revision ${current} was saved by ${who}${createdAt ? ` at ${createdAt}` : ''}`
    : `${who} saved a newer revision`;
  const from = base?.source === 'last_read' ? ', taken from your last read of the page here' : '';
  const based = base?.id !== undefined ? `the revision your change was based on (${base.id}${from})` : 'the revision your change was based on';
  const head = `The page changed after ${based}: ${saved}.`;
  if (command === 'kb.page_content_write') {
    return `${head} Nothing was written. Do not send the same body again and do not force it with overwrite: your draft would wipe out that newer change. `
      + 'Read the page again (kb.page_get with saveTo or includeBody), make your change on the current text and keep the other change, '
      + 'then write with baseRevisionId set to the revision_id you just read. If the two changes contradict each other, ask the person which to keep.';
  }
  if (command === 'kb.page_html_edit') {
    return `${head} Nothing was saved. Run kb.page_html_blocks again (it reads the current revision), find your blocks there (numbers and hashes may have changed) `
      + 'and send the edits again with its revision_id as baseRevisionId. Use overwriteRevisionId only when the person has told you to discard that newer change.';
  }
  return `${head} Nothing was changed. Read the page again and act on its current revision.`;
}

function conflictDetails(command, meta, base) {
  const out = {};
  const current = count(meta?.current_revision_id);
  const authorId = str(meta?.current_revision_author_id);
  const authorType = str(meta?.current_revision_author_type);
  const createdAt = str(meta?.current_revision_created_at);
  if (current) out.currentRevisionId = current;
  if (authorId) out.currentRevisionAuthorId = authorId;
  if (authorType) out.currentRevisionAuthorType = authorType;
  if (createdAt) out.currentRevisionCreatedAt = createdAt;
  if (base?.id !== undefined) {
    out.baseRevisionId = base.id;
    if (base.source) out.baseSource = base.source;
  }
  out.hint = conflictHint(command, { current: current || undefined, authorType, createdAt, base });
  return out;
}

const REREAD_BLOCKS = 'Run kb.page_html_blocks again and use the block numbers, hashes and revision_id it prints now; never guess a number or a hash.';

function blockMismatchHint(block, reason) {
  const which = block !== undefined ? `Block ${block}` : 'A block';
  switch (reason) {
    case 'unknown_block':
      return `${which} does not exist in the base revision you sent, so nothing was saved. ${REREAD_BLOCKS}`;
    case 'block_changed':
      return `${which} of the base revision you sent has other text than the hash says, so nothing was saved: the number or hash is not from that revision. ${REREAD_BLOCKS}`;
    case 'block_locked':
      return `${which} holds markup a saved edit would not keep (a comment, or an attribute or style outside the kept list), so its content cannot be replaced with html or text; nothing was saved. `
        + 'It can still be removed (delete: true) or restyled (style). To change its text, edit the full body instead: kb.page_get with saveTo, change that block in the file, '
        + 'then kb.page_content_write with baseRevisionId set to the revision_id you read.';
    default:
      return `An edit does not match the base revision, so nothing was saved. ${REREAD_BLOCKS}`;
  }
}

const STYLE_RULES = 'fontSize: a length in px, pt, em, rem or % (up to 3 digits and 2 decimals) or a keyword (xx-small to xx-large, smaller, larger); '
  + 'color: #rgb, #rgba, #rrggbb, #rrggbbaa, rgb() / rgba() or a color name; textAlign: left, right, center, justify, start or end; '
  + 'an empty string removes the block\'s own value';

function editInvalidHint(block, reason) {
  const of = block !== undefined ? ` for block ${block}` : '';
  const fix = 'Nothing was saved: fix the edits and send them again.';
  switch (reason) {
    case 'duplicate': return `More than one edit names block ${block ?? '?'}: put all changes of one block into one edit (html or text, and style). ${fix}`;
    case 'empty': return `The edit${of} changes nothing: give html or text (new content), style, or delete: true. ${fix}`;
    case 'delete_and_edit': return `The edit${of} both removes the block and changes it: send either delete: true or the change. ${fix}`;
    case 'invalid_style': return `A style value${of} is not allowed (${STYLE_RULES}). ${fix}`;
    case 'overwrite_not_newer': return `overwriteRevisionId must be the newer revision named in the conflict (above baseRevisionId). ${fix}`;
    default: return `An edit is not valid. ${fix}`;
  }
}

const EDIT_FORBIDDEN_HINT = 'You may read this page but not change its content, so nothing was saved. Do not try another way to write it '
  + '(kb.page_content_write is refused the same way). Tell the person you cannot edit this page, and ask them to make the change or to give you edit access.';

const NOT_HTML_HINT = 'This page is not an HTML page, so it has no blocks to edit one by one; nothing was changed. '
  + 'Read it with kb.page_get (saveTo or includeBody), change the text, and write it with kb.page_content_write and baseRevisionId set to the revision_id you read.';

const FROZEN_HINT = 'This page is frozen (read-only), so nothing was written. Do not retry and do not work around it (for example by copying it to a new page) unless the person asks for that: '
  + 'tell them the page is read-only.';

function pageEditDetails(command, code, envelope, err, params) {
  const meta = envelope?.meta && typeof envelope.meta === 'object' ? envelope.meta : {};
  switch (code) {
    case KB_REVISION_CONFLICT: {
      const given = count(params?.baseRevisionId ?? params?.base_revision_id);
      const base = err?.kbBase ?? (given ? { id: given, source: 'given' } : undefined);
      return conflictDetails(command, meta, base);
    }
    case KB_PAGE_EDIT_BLOCK_MISMATCH:
    case KB_PAGE_EDIT_INVALID: {
      const out = {};
      const block = count(meta.block) || undefined;
      const reason = str(meta.reason);
      if (block !== undefined) out.block = block;
      if (reason) out.reason = reason;
      out.hint = code === KB_PAGE_EDIT_INVALID ? editInvalidHint(block, reason) : blockMismatchHint(block, reason);
      return out;
    }
    case KB_PAGE_EDIT_FORBIDDEN: return { hint: EDIT_FORBIDDEN_HINT };
    case KB_PAGE_NOT_HTML: return { hint: NOT_HTML_HINT };
    case KB_PAGE_FROZEN: return { hint: FROZEN_HINT };
    default: return null;
  }
}

// The hint for a refused reply / edit / delete, by code (and 422 status).
function commentWriteHint(command, code, status) {
  switch (code) {
    case KB_COMMENT_DELETE_UNCONFIRMED: return DELETE_UNCONFIRMED_HINT;
    case KB_COMMENT_NOT_AUTHOR: return NOT_AUTHOR_HINT;
    case KB_COMMENT_AGENT_FORBIDDEN: return AGENT_FORBIDDEN_HINT;
    case KB_COMMENT_NOT_FOUND:
      if (command === 'kb.page_comment_reply') return REPLY_NOT_FOUND_HINT;
      if (command === 'kb.page_comment_delete') return DELETE_NOT_FOUND_HINT;
      return COMMENT_WRITES.has(command) ? EDIT_NOT_FOUND_HINT : undefined;
    default:
      return status === 422 && COMMENT_WRITES.has(command) ? COMMENT_INPUT_HINT : undefined;
  }
}

export function kbErrorDetails(command, params, err) {
  const envelope = err?.body?.error && typeof err.body.error === 'object' ? err.body.error : null;
  const code = str(envelope?.code);
  const out = {};
  if (code) out.code = code;

  if (code === KB_COMMENTS_DISABLED) {
    out.hint = COMMENT_WRITES.has(command) ? COMMENTS_DISABLED_WRITE_HINT : COMMENTS_DISABLED_HINT;
    return out;
  }
  const commentHint = commentWriteHint(command, code, err?.status);
  if (commentHint) {
    out.hint = commentHint;
    return out;
  }
  const kbId = str(envelope?.meta?.kb_id) ?? str(params?.kbId) ?? str(params?.kb_id);

  if (code === KB_PAGE_CONTENT_TOO_LARGE) {
    const meta = { ...envelope?.details, ...envelope?.meta };
    const limitBytes = count(meta.limit_bytes) ?? KB_PAGE_BODY_LIMIT_BYTES;
    const actualBytes = count(meta.actual_bytes);
    out.limitBytes = limitBytes;
    if (actualBytes !== undefined) out.actualBytes = actualBytes;
    out.hint = pageTooLargeHint(limitBytes, actualBytes);
    return out;
  }
  if (code === KB_HTML_DISABLED) {
    out.hint = HTML_DISABLED_HINT;
    return out;
  }
  const editDetails = pageEditDetails(command, code, envelope, err, params);
  if (editDetails) return Object.assign(out, editDetails);
  if (err?.status === 413 && PAGE_WRITES.has(command)) {
    out.hint = TRANSPORT_TOO_LARGE_HINT;
    return out;
  }

  if (code === KB_NOT_FOUND) {
    if (kbId) out.kbId = kbId;
    out.hint = kbGoneHint(kbId);
    return out;
  }
  if (err?.status !== 404) return out;

  if (!envelope) {
    // Not cws-core's answer: only point at the check, never "the KB is gone".
    if (command === 'kb.page_create') {
      if (kbId) out.kbId = kbId;
      out.hint = noEnvelopeHint(kbId);
    } else if (command === 'kb.page_restore_trash') {
      out.hint = RESTORE_NO_ENVELOPE_HINT;
    }
    return out;
  }

  if (command === 'kb.page_create') {
    if (kbId) out.kbId = kbId;
    const parentId = str(params?.parentId) ?? str(params?.parentNodeId);
    // A missing knowledge base is KB_NOT_FOUND (above). With a parent folder,
    // another 404 can be that folder, or a knowledge base cws-core could not
    // read back.
    if (parentId) out.hint = parentHint(kbId, parentId);
    return out;
  }
  if (command === 'kb.page_restore_trash') {
    out.hint = RESTORE_HINT;
  }
  return out;
}
