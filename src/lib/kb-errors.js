/**
 * Extra fields for a failed KB CLI command, so an Agent reads a page write
 * into a deleted or unknown knowledge base for what it is.
 *
 * Since cws-kb !290, creating a page in a knowledge base that does not exist
 * or was deleted (trashed) is refused with NotFound; a knowledge base the
 * caller can no longer see (e.g. access revoked) answers the same. cws-core
 * answers it on `kb.page_create` as 404 `KB_NOT_FOUND` with `meta.kb_id`; a
 * cws-core without that code answers a plain 404 (`KB_ERROR`). Either way it is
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
 * Reading page comments (`kb.page_comments`) on a server without them is not
 * "page not found": an older cws-core has no comments route and answers a
 * 404 without an error code (chi's "404 page not found"), and a workspace with
 * comments switched off answers 403 `KB_COMMENTS_DISABLED`. Both get a hint
 * that the server cannot show comments yet; the route-missing 404 also gets
 * the CLI's own code `KB_COMMENTS_UNSUPPORTED` and a message of its own (see
 * commentsRouteMissing). A 404 with a code is about the page itself.
 *
 * Returned fields (all optional, added next to `error` / `status`):
 *   code        — cws-core's stable error code, when the response carried one
 *   kbId        — the knowledge base the write was aimed at
 *   limitBytes  — the page body limit (413 KB_PAGE_CONTENT_TOO_LARGE)
 *   actualBytes — the refused body's size (413 KB_PAGE_CONTENT_TOO_LARGE)
 *   hint        — what the error means and what to do
 */

export const KB_NOT_FOUND = 'KB_NOT_FOUND';
export const KB_PAGE_CONTENT_TOO_LARGE = 'KB_PAGE_CONTENT_TOO_LARGE';
export const KB_HTML_DISABLED = 'KB_HTML_DISABLED';
export const KB_COMMENTS_DISABLED = 'KB_COMMENTS_DISABLED';
// Not a cws-core code: the CLI's name for a server without the page comments
// route (a 404 without an error code on kb.page_comments).
export const KB_COMMENTS_UNSUPPORTED = 'KB_COMMENTS_UNSUPPORTED';

// Page body limit, every format: 10 MiB counted as UTF-8 bytes of the body.
export const KB_PAGE_BODY_LIMIT_BYTES = 10 * 1024 * 1024;

const PAGE_WRITES = new Set(['kb.page_create', 'kb.page_content_write']);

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

// Message for the route-missing 404; the server's own text there is chi's
// "404 page not found", which reads as if the KB page did not exist.
export const COMMENTS_UNSUPPORTED_MESSAGE = 'This server does not support page comments yet (it has no page comments route), so no comments were read.';

const COMMENTS_NOT_AVAILABLE = 'The page itself is not missing: do not report it as not found and do not retry. '
  + 'Tell the person you cannot read the page\'s comments here yet and ask them to paste the comments you should look at into the chat.';

const COMMENTS_UNSUPPORTED_HINT = 'This server does not support page comments yet (an older server without the comments route), so no comments were read. '
  + COMMENTS_NOT_AVAILABLE
  + ' (If other KB commands also fail without a cws-core error body, it is a connection or configuration problem instead.)';

const COMMENTS_DISABLED_HINT = 'Page comments are not switched on in this workspace yet, so no comments were read. ' + COMMENTS_NOT_AVAILABLE;

function errorCode(err) {
  const envelope = err?.body?.error && typeof err.body.error === 'object' ? err.body.error : null;
  return str(envelope?.code);
}

// kb.page_comments answered 404 without a cws-core error code: the server has
// no comments route (an older cws-core), not a missing page.
export function commentsRouteMissing(err) {
  return err?.status === 404 && !errorCode(err);
}

export function kbErrorDetails(command, params, err) {
  const envelope = err?.body?.error && typeof err.body.error === 'object' ? err.body.error : null;
  const code = str(envelope?.code);
  const out = {};
  if (code) out.code = code;

  if (code === KB_COMMENTS_DISABLED) {
    out.hint = COMMENTS_DISABLED_HINT;
    return out;
  }
  if (command === 'kb.page_comments' && commentsRouteMissing(err)) {
    out.code = KB_COMMENTS_UNSUPPORTED;
    out.hint = COMMENTS_UNSUPPORTED_HINT;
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
    // Without a parent folder, cws-kb's NotFound can only be the knowledge
    // base. With one, an older cws-core cannot say which is missing.
    out.hint = parentId ? parentHint(kbId, parentId) : kbGoneHint(kbId);
    return out;
  }
  if (command === 'kb.page_restore_trash') {
    out.hint = RESTORE_HINT;
  }
  return out;
}
