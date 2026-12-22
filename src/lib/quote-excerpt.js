/**
 * Quoted excerpt (phase 1).
 *
 * When a user quotes part of a message, the web FE sends `parent_id` plus
 * message metadata
 *
 *   quote_excerpts: { version: 1, items: [{ message_id, text, offset?, truncated? }] }
 *
 * and when the quoted original is recalled, cws-comm rewrites the item into a
 * tombstone `{ message_id, recalled: true }`. `metadata` is an opaque
 * pass-through any client can write, so it is read with the same lenient
 * rules as the FE's `readQuoteExcerpt`: anything unexpected means "no excerpt"
 * and the inbound text stays exactly as for a plain reply. A verified excerpt
 * replaces the quoted text in <replying-to> (see verifiedExcerptText).
 */

import { formatStructuredForModel } from './structured-body.js';
import { agentContextItems } from './message-context.js';

export const MAX_EXCERPT_CODE_POINTS = 1000;

/**
 * The quoted message's full text: shown in <replying-to> and the text the
 * excerpt is checked against. A card has no `body.text` and the detail path
 * nulls `message.content`, so without the structured arm a card quotes only
 * as its `fallback_text` and an excerpt of any field is not found (so
 * <replying-to> falls back to the full text).
 * Same expansion as the forward path uses for a received card.
 */
export function quotedMessageText(q) {
  const qStructured = (q?.content && typeof q.content === 'object') ? q.content : {};
  return qStructured.body?.text
    || (typeof q?.message?.content === 'string' ? q.message.content : '')
    || formatStructuredForModel(q)
    || q?.message?.fallback_text
    || '';
}

/**
 * @returns {null | { kind: 'recalled' } | { kind: 'excerpt', text: string }}
 */
export function quoteExcerptFrom(msg, parentId) {
  if (!msg || typeof msg !== 'object' || parentId === undefined || parentId === null) return null;
  const meta = [msg.metadata, msg.message?.metadata]
    .find((m) => m && typeof m === 'object' && !Array.isArray(m) && 'quote_excerpts' in m);
  const qe = meta?.quote_excerpts;
  if (!qe || typeof qe !== 'object' || Array.isArray(qe)) return null;
  if (qe.version !== 1 || !Array.isArray(qe.items)) return null;

  // Phase 1 sends exactly one item; later items are a phase-2 extension.
  const item = qe.items[0];
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  if (typeof item.message_id !== 'string' || item.message_id !== String(parentId)) return null;
  // A tombstone may still carry a stale `text`; it must never be shown.
  if (item.recalled === true) return { kind: 'recalled' };
  if (typeof item.text !== 'string' || !item.text.trim()) return null;

  return { kind: 'excerpt', text: capExcerpt(item.text) };
}

function capExcerpt(text) {
  const chars = [...text];
  return chars.length > MAX_EXCERPT_CODE_POINTS ? chars.slice(0, MAX_EXCERPT_CODE_POINTS).join('') : text;
}

/**
 * The quoted excerpt of a reply, context first (OPENM-1351): the first `quote`
 * item of `metadata.context` (audience=agent) whose `attrs.message-id` is the
 * replied-to message — `attrs.recalled: true` is a tombstone, else
 * `data.text` is the excerpt — then the old `quote_excerpts` key. Same result
 * shape as quoteExcerptFrom, so <replying-to> is the same either way.
 *
 * @returns {null | { kind: 'recalled' } | { kind: 'excerpt', text: string }}
 */
export function quoteExcerptOf(msg, parentId) {
  if (parentId === undefined || parentId === null) return null;
  for (const item of agentContextItems(msg, 'quote')) {
    // A string id only, like the old key: cws-comm's recall cascade matches
    // string ids, so a numeric one would never be tombstoned.
    const id = item.attrs['message-id'];
    if (typeof id !== 'string' || id !== String(parentId)) continue;
    // A tombstone may still carry a stale text; it must never be shown.
    if (item.attrs.recalled === true) return { kind: 'recalled' };
    const text = item.data?.text;
    if (typeof text !== 'string' || !text.trim()) continue;
    return { kind: 'excerpt', text: capExcerpt(text) };
  }
  return quoteExcerptFrom(msg, parentId);
}

// The FE selects rendered text, so markdown syntax is reduced to what a reader
// sees before comparing. The excerpt side only drops marker characters: the
// rules that delete content (fence lines, link targets) run on the original
// alone, or they would hide arbitrary text inside a tampered excerpt.
function stripMarkers(s) {
  return String(s)
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')               // headings
    .replace(/^[ \t]*>[ \t]?/gm, '')                    // blockquotes
    .replace(/^[ \t]*[-*+][ \t]+/gm, '')                // bullet markers
    .replace(/[*_`~]/g, '')                             // emphasis / inline code
    .replace(/\s+/g, ' ')
    .trim();
}

function renderedText(markdown) {
  return stripMarkers(String(markdown)
    .replace(/^[ \t]*(?:```|~~~).*$/gm, '')            // code fences
    .replace(/^[ \t]*(?:[-*_=][ \t]*){3,}$/gm, '')      // rules, setext underlines
    .replace(/^([ \t]*(?:>[ \t]?)*)\d+[.)][ \t]+/gm, '$1') // ordered markers (also inside blockquotes): digits are content in an excerpt
    // No `[` / `(` inside the classes: keeps it linear on input with many `[`.
    .replace(/!?\[([^[\]]*)\]\([^()]*\)/g, '$1'));      // links / images → text
}

/**
 * The excerpt text to show in <replying-to> in place of the quoted message's
 * full text, or null when there is none to show: no excerpt, a tombstone (the
 * quoted text was recalled), or an excerpt not found in `parentText`.
 *
 * The excerpt comes from the quoting client, not from the quoted message, yet
 * <replying-to> names the quoted author, so only an excerpt that appears in
 * the quoted text is shown; otherwise the full quoted text is shown instead.
 */
export function verifiedExcerptText(excerpt, parentText) {
  if (excerpt?.kind !== 'excerpt') return null;
  const needle = stripMarkers(excerpt.text);
  return needle !== '' && renderedText(parentText ?? '').includes(needle) ? excerpt.text : null;
}

// ── Multi-quote (cws-fe SPEC message-excerpt-quote AC-43..AC-57) ────────────
//
// A message can carry up to 10 `quote` items (audience=agent), each with an
// optional note, from a chat message or another source (kb-doc, issue, ...):
//
//   { type: 'quote', audience: 'agent',
//     attrs: { 'message-id'?, 'source-kind'?, 'source-id'?, n?, offset?, truncated?, recalled? },
//     data:  { text?, note?, title?, href? } }
//
// <replying-to> shows at most the one excerpt quoting parent_id, so every
// other quote and every note would be lost. quoteItemsOf reads them all, in
// order, for the <quotes> block (message.js). The one-quote shape of phase 1
// (exactly one item, quoting parent_id, no note) gives [] so that envelope
// stays byte-identical.

export const MAX_QUOTE_ITEMS = 10;
export const MAX_NOTE_CODE_POINTS = 500;
const MAX_TITLE_CODE_POINTS = 200;
const MAX_HREF_CODE_POINTS = 2000;
const KIND_RE = /^[a-z][a-z0-9-]{0,31}$/;

const nonBlank = (v) => typeof v === 'string' && v.trim() !== '';
const capCodePoints = (s, max) => {
  const chars = [...s];
  return chars.length > max ? chars.slice(0, max).join('') : s;
};

// An in-app route only (same rule as cws-fe isQuoteHref in spirit): starts
// with one `/`, no backslash, whitespace or control characters.
function inAppHref(v) {
  if (typeof v !== 'string' || !v.startsWith('/') || v.startsWith('//')) return undefined;
  if (/[\\\s\p{Cc}\p{Cf}]/u.test(v) || [...v].length > MAX_HREF_CODE_POINTS) return undefined;
  return v;
}

function readQuoteItem(item) {
  const { attrs } = item;
  const data = item.data && typeof item.data === 'object' ? item.data : {};
  const messageId = typeof attrs['message-id'] === 'string' && attrs['message-id'] ? attrs['message-id'] : undefined;
  const sourceId = typeof attrs['source-id'] === 'string' && attrs['source-id'] ? attrs['source-id'] : undefined;
  // No source-kind but a message-id: an older chat-message writer / tombstone.
  let kind = attrs['source-kind'];
  if (kind === undefined && messageId) kind = 'chat-message';
  if (typeof kind !== 'string' || !KIND_RE.test(kind)) return null;
  const id = kind === 'chat-message' ? (messageId ?? sourceId) : sourceId;
  if (!id) return null;

  const out = { kind, id };
  if (Number.isSafeInteger(attrs.n) && attrs.n > 0) out.n = attrs.n;
  if (nonBlank(data.note)) out.note = capCodePoints(data.note, MAX_NOTE_CODE_POINTS);
  // A tombstone keeps its place, number and note; never any leftover text,
  // title or link.
  if (attrs.recalled === true) {
    out.recalled = true;
    return out;
  }
  // No text: kept only for its note, which is the sender's own words.
  if (nonBlank(data.text)) {
    out.text = capExcerpt(data.text);
    if (attrs.truncated === true || out.text !== data.text) out.truncated = true;
  } else if (!out.note) {
    return null;
  }
  if (nonBlank(data.title)) out.title = capCodePoints(data.title, MAX_TITLE_CODE_POINTS);
  const href = inAppHref(data.href);
  if (href) out.href = href;
  return out;
}

/**
 * Every quote of a message (audience=agent `quote` items, in order, at most
 * MAX_QUOTE_ITEMS), or [] when there is none or the message has the phase-1
 * one-quote shape, which <replying-to> already shows. Malformed items are
 * dropped on their own.
 *
 * Each entry: { kind, id, n?, text?, truncated?, note?, title?, href?,
 * recalled?, parent? } — `parent` marks a chat-message quote of parent_id.
 * `text` is absent on a tombstone and on an item with a note but no text;
 * `truncated` is set by the client or when the excerpt cap cut the text.
 * Numbering follows the read-side rule (AC-54): when no item carries `n`,
 * items are numbered by position; otherwise only items with their own `n`
 * are numbered.
 *
 * @returns {Array<object>}
 */
export function quoteItemsOf(msg, parentId) {
  const items = [];
  for (const raw of agentContextItems(msg, 'quote')) {
    const it = readQuoteItem(raw);
    if (!it) continue;
    if (it.kind === 'chat-message' && parentId !== undefined && parentId !== null
      && it.id === String(parentId)) it.parent = true;
    items.push(it);
    if (items.length >= MAX_QUOTE_ITEMS) break;
  }
  if (items.length === 0) return [];
  if (items.length === 1 && items[0].parent && !items[0].note) return [];
  if (!items.some((it) => it.n !== undefined)) items.forEach((it, i) => { it.n = i + 1; });
  return items;
}
