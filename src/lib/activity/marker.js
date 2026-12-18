/**
 * [OM-RUN …] marker: ties a runtime input back to the openmax run it belongs to.
 *
 * comm-bridge prefixes every C4 message that has a registered run with
 * `[OM-RUN r_xxxxxxxx] ` (20 chars, trailing space included). The collector
 * later sees that text again as a runtime log input and has to decide whether
 * the input really is that run's message. There is no attacker model (every
 * other channel is used by the owner), so the checks guard against
 * misattribution only:
 *
 *   1. anchor  — the marker is recognised at the start of a message only:
 *                character 0 of the input, or (merged input, see
 *                splitInputSegments) right after the previous message's C4
 *                `reply via` line — never in the middle of a message body;
 *   2. run     — the run id is a live (not closed) run on this host;
 *   3. tag     — the marker is followed by the openmax envelope tag;
 *   4. reply   — the last C4 `reply via` line names channel "openmax" and an
 *                endpoint equal (after normalisation) to the run's endpoint;
 *   5. context — when available, the <message-context conversation-id> (inline,
 *                or from the C4 spill file) matches the run's conversation.
 *
 * Any failed check means "no marker": the input is treated as foreign.
 */

import crypto from 'crypto';
import fs from 'fs';
import {
  RUN_ID_RE, INPUT_HEAD_CHARS, SPILL_READ_BYTES, STOP_ALL_NOTICE_RE, STOP_ALL_NOTICE_MAX_CHARS,
} from './constants.js';

const MARKER_RE = /^\[OM-RUN (r_[0-9a-f]{8})\] /;
export const MARKER_LENGTH = 20;
const OPENMAX_TAGS = ['[OPENMAX DM]', '[OPENMAX GROUP:'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Segments that vary per message rather than naming the conversation scope.
// `type` names the conversation's session-group kind (multi-session Core only),
// which follows from the conversation id, so an endpoint with and without it
// is the same destination. OpenMax has no threads any more: a legacy `thread`
// part is ignored and the message goes to the leading conversation, so it does
// not name a different destination either.
const VOLATILE_SEGMENTS = new Set(['reply', 'parent', 'msg', 'req', 'type', 'thread']);

export function newRunId(exists = () => false) {
  for (let i = 0; i < 16; i++) {
    const id = `r_${crypto.randomBytes(4).toString('hex')}`;
    if (!exists(id)) return id;
  }
  throw new Error('newRunId: could not find a free run id');
}

export function formatMarker(runId) {
  if (!RUN_ID_RE.test(runId)) throw new Error(`formatMarker: invalid run id ${runId}`);
  return `[OM-RUN ${runId}] `;
}

/** Recognises the marker at character 0 only — no newline / prefix variants. */
export function parseMarker(head) {
  if (typeof head !== 'string') return null;
  const m = MARKER_RE.exec(head);
  return m ? { runId: m[1] } : null;
}

/** The text right after the marker must be the openmax envelope tag. */
export function startsWithOpenmaxTag(head) {
  if (typeof head !== 'string' || !parseMarker(head)) return false;
  const rest = head.slice(MARKER_LENGTH);
  return OPENMAX_TAGS.some((t) => rest.startsWith(t));
}

/**
 * Normalise a C4 endpoint so semantically equal endpoints compare equal:
 * trim segments, lowercase a uuid base id and segment keys, drop per-message
 * segments (reply / parent / msg / req), the conversation-kind `type` and a
 * legacy `thread` part, keep scope segments (root and any unknown key), sort
 * the kept segments by key.
 */
export function normEndpoint(endpoint) {
  const parts = String(endpoint ?? '').split('|').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return '';
  let base = parts.shift();
  if (UUID_RE.test(base)) base = base.toLowerCase();
  const kept = [];
  for (const seg of parts) {
    const idx = seg.indexOf(':');
    const key = (idx === -1 ? seg : seg.slice(0, idx)).trim().toLowerCase();
    const value = idx === -1 ? '' : seg.slice(idx + 1).trim();
    if (VOLATILE_SEGMENTS.has(key)) continue;
    kept.push([key, UUID_RE.test(value) ? value.toLowerCase() : value]);
  }
  kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return [base, ...kept.map(([k, v]) => `${k}:${v}`)].join('|');
}

/**
 * The `msg:<id>` segment of a C4 endpoint — the inbound message a reply to it
 * answers (OPENM-1337) — or null. normEndpoint drops it on purpose (it compares
 * destinations); this reads it for matching a reply to its run.
 */
export function endpointSourceMessageId(endpoint) {
  const parts = String(endpoint ?? '').split('|').slice(1);
  for (const seg of parts) {
    const idx = seg.indexOf(':');
    if (idx === -1 || seg.slice(0, idx).trim().toLowerCase() !== 'msg') continue;
    const v = seg.slice(idx + 1).trim();
    if (v) return v;
  }
  return null;
}

const MESSAGE_CONTEXT_RE = /<message-context conversation-id="([^"]*)"/;
// The bridge's structural header (message.js); user text cannot forge it
// (angle brackets in the body are escaped).
const SOURCE_MESSAGE_RE = /<message-context conversation-id="[^"]*" source-message-id="([^"]*)"\/>/;
const SPILL_RE = /\[C4\] ⚠️ TRUNCATED[^\n]*?message file: (\S*comm-bridge\/attachments\/conv-(\d+)\/message\.txt)/g;
// The runtime writes the reply-via line with either double or single quotes
// (`node … "ch" "ep"` or `node '…' 'ch' 'ep'`); accept both, same pair on both values.
const REPLY_VIA_RE = /---- reply via: node \S+ (?:"([^"]+)" "([^"]+)"|'([^']+)' '([^']+)')/g;

function lastMatch(re, text) {
  re.lastIndex = 0;
  let m;
  let last = null;
  while ((m = re.exec(text)) !== null) last = m;
  return last;
}

/**
 * Pull the three structural values the marker checks need out of one input
 * body. Local use only — none of this ever leaves the host.
 */
export function parseInputCtx(content) {
  const text = typeof content === 'string' ? content : '';
  const ctx = {};
  const spill = lastMatch(SPILL_RE, text);
  if (spill) {
    ctx.spillPath = spill[1];
    ctx.spillConvId = spill[2];
  } else {
    const mc = MESSAGE_CONTEXT_RE.exec(text);
    if (mc) ctx.convAttr = mc[1];
    const sm = SOURCE_MESSAGE_RE.exec(text);
    if (sm) ctx.sourceMessageId = sm[1];
  }
  const rv = lastMatch(REPLY_VIA_RE, text);
  if (rv) ctx.replyVia = { channel: rv[1] ?? rv[3], endpoint: rv[2] ?? rv[4] };
  return ctx;
}

/**
 * Split one runtime input into the C4 messages it carries.
 *
 * While the agent is busy the runtime queues incoming C4 messages and later
 * delivers several of them as ONE input (a user prompt, or a mid-turn
 * queued_command / absorbed prompt), concatenated in arrival order. C4 ends
 * every message with its `---- reply via: …` line, so a message boundary is
 * the end of such a line that is followed by the next message's `[…]`
 * envelope tag; whitespace the runtime may put between two messages is
 * dropped. A single message yields one segment (the whole text),
 * exactly as before.
 *
 * @returns {{ head: string, ctx: object }[]}  head: first INPUT_HEAD_CHARS of
 *   the segment (marker anchor), ctx: parseInputCtx of the segment alone (its
 *   own reply-via / spill file / message-context).
 */
const NEXT_MESSAGE_RE = /^\s*\[/;

export function splitInputSegments(content) {
  const text = typeof content === 'string' ? content : '';
  const cuts = [];
  REPLY_VIA_RE.lastIndex = 0;
  let m;
  while ((m = REPLY_VIA_RE.exec(text)) !== null) {
    const end = m.index + m[0].length;
    // A boundary only where the next C4 message envelope (`[…`) begins: a
    // reply-via-looking line inside a body does not split the message.
    if (NEXT_MESSAGE_RE.test(text.slice(end, end + 64))) cuts.push(end);
  }
  const pieces = [];
  let from = 0;
  for (const end of cuts) {
    pieces.push(text.slice(from, end));
    from = end;
  }
  const rest = text.slice(from);
  if (pieces.length === 0 || rest.trim()) pieces.push(rest);
  return pieces.map((piece, i) => {
    // Only a later message may start after separator whitespace; the first
    // keeps the strict character-0 anchor.
    const seg = i === 0 ? piece : piece.replace(/^\s+/, '');
    const out = { head: seg.slice(0, INPUT_HEAD_CHARS), ctx: parseInputCtx(seg) };
    const notice = stopAllNoticeOf(seg, { first: i === 0 });
    if (notice) out.stopNotice = notice;
    return out;
  });
}

/**
 * The platform's stop-all notice (OPENM-1831, STOP_ALL_NOTICE_RE) a message of
 * an input is, or null. Core types the notice as a prompt of its own: one
 * line, no C4 envelope and no `reply via` line. It is accepted only where such
 * a prompt can sit:
 *   - first: at character 0 of the input (the runtime may have appended
 *     other queued messages after its line);
 *   - a later message of a merged input: the message is that one line and
 *     nothing else. Text inside a C4 message body after a `reply via`-looking
 *     line is a later segment that still runs to its own message's real
 *     `reply via` line, so it is never taken for a notice.
 * The line is read up to STOP_ALL_NOTICE_MAX_CHARS only. A C4 message puts
 * its ` ---- reply via:` suffix at the end of its last line, so a one-line
 * message body that copies the notice is not one either.
 *
 * Not recognised: a notice in the middle of a merged input with more
 * messages after it (its message is not that one line). Such a merged input
 * is the runtime taking queued prompts together, i.e. an echo of a notice
 * whose enqueue was already seen and acted on, so no stop is lost.
 *
 * @returns {string|null} the notice line (trimmed)
 */
export function stopAllNoticeOf(text, { first = true } = {}) {
  if (typeof text !== 'string' || !text.startsWith('[')) return null;
  const window = text.slice(0, STOP_ALL_NOTICE_MAX_CHARS + 1);
  const nl = window.search(/[\r\n]/);
  if (nl < 0 && text.length > STOP_ALL_NOTICE_MAX_CHARS) return null;
  const line = (nl < 0 ? window : window.slice(0, nl)).trim();
  if (!first && text.trim() !== line) return null;
  if (line.includes('---- reply via:') || !STOP_ALL_NOTICE_RE.test(line)) return null;
  return line;
}

/**
 * The first SPILL_READ_BYTES of a C4 spill file
 * (comm-bridge/attachments/conv-<n>/message.txt only), or null when the path
 * is not one or cannot be read.
 */
export function readSpillHead(p) {
  if (typeof p !== 'string' || !/comm-bridge\/attachments\/conv-\d+\/message\.txt$/.test(p)) return null;
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(SPILL_READ_BYTES);
    const n = fs.readSync(fd, buf, 0, SPILL_READ_BYTES, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

/** Message-context conversation id from the first bytes of a spill file. */
export function messageContextFromSpillHead(head) {
  const mc = MESSAGE_CONTEXT_RE.exec(String(head ?? ''));
  return mc ? mc[1] : null;
}

/** Message-context source message id from the first bytes of a spill file. */
export function sourceMessageIdFromSpillHead(head) {
  const sm = SOURCE_MESSAGE_RE.exec(String(head ?? ''));
  return sm ? sm[1] : null;
}

/**
 * Decide whether one input belongs to a run.
 *
 * @param {{head: string, ctx: object}} input
 * @param {{getRun: (id: string) => object|undefined,
 *          readSpillHead?: (path: string) => string|null}} deps
 * @returns {{ run: object|null, reason: string|null }}  reason is null when the
 *   input simply carries no marker, otherwise the rejection reason
 *   (run | tag | endpoint | endpoint_after_anchor_ok | context).
 */
export function resolveMarkedRun(input, { getRun, readSpillHead } = {}) {
  const mk = parseMarker(input?.head);
  if (!mk) return { run: null, reason: null };
  const run = getRun?.(mk.runId);
  if (!run || run.state === 'closed') return { run: null, reason: 'run' };
  if (!startsWithOpenmaxTag(input.head)) return { run: null, reason: 'tag' };

  const ctx = input.ctx || {};
  const rv = ctx.replyVia;
  // No genuine openmax reply-via line although anchor, run and tag all passed:
  // almost always C4 skipped its own suffix because the body already held a
  // line that looks like one (hasLegacyReplyViaSuffix). Reported separately.
  if (!rv || rv.channel !== 'openmax') return { run: null, reason: 'endpoint_after_anchor_ok' };
  if (normEndpoint(rv.endpoint) !== normEndpoint(run.endpoint)) return { run: null, reason: 'endpoint' };

  // Extra checks — only ever reject, and only when the value is available.
  if (ctx.spillConvId) {
    if (run.c4_id != null && String(run.c4_id) !== String(ctx.spillConvId)) {
      return { run: null, reason: 'context' };
    }
    const head = ctx.spillPath && readSpillHead ? readSpillHead(ctx.spillPath) : null;
    const conv = head ? messageContextFromSpillHead(head) : null;
    if (conv && run.context_conversation_id && conv !== run.context_conversation_id) {
      return { run: null, reason: 'context' };
    }
  } else if (ctx.convAttr && run.context_conversation_id && ctx.convAttr !== run.context_conversation_id) {
    return { run: null, reason: 'context' };
  }
  return { run, reason: null };
}
