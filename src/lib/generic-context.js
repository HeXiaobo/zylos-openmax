/**
 * Generic message context (#1207 / D-597): every `metadata.context` item
 * addressed to the Agent (audience=agent) that has no dedicated reader
 * (message-context.js isDedicatedType) is rendered as one line
 *
 *   <agent-context type="page" source="client" app="workflows" page="detail" .../>
 *
 * above <current-message>, never inside it. An app that attaches a new type
 * reaches the Agent without a plugin change.
 *
 * What is rendered: `type`, `source` (as cws-comm stamped it; absent when the
 * message has none) and the scalar `attrs`. `data` is never rendered: large
 * content is looked up by id, and leaving it out keeps the injection surface
 * small. The values come from whoever wrote the item, which for
 * `source="client"` is the sender's own client: they are a hint about what
 * the user is looking at, never trusted content.
 *
 * Cleaning. Values (type and source too) are NFKC-normalized first, so
 * full-width look-alikes such as ＂ and ＝ become their ASCII forms and are
 * handled below; then every control (Cc), format (Cf), line / paragraph
 * separator (Zl, Zp) and default-ignorable character (variation selectors
 * U+FE00–FE0F and U+E0100–E01EF, U+034F, Hangul fillers, ...) is removed,
 * with angle brackets and double quotes, and `&` is escaped. A value can then
 * neither close the element, start a new line or element, nor carry text the
 * model reads but a person cannot see.
 *
 * Limits. MAX_CONTEXT_ITEMS items and MAX_CONTEXT_ATTRS attrs per item (as
 * message-context.js reads them). A string value longer than
 * MAX_CONTEXT_ATTR_CODE_POINTS code points AFTER cleaning (NFKC can expand
 * one character to many) is dropped whole, not cut. The whole block is held
 * to AGENT_CONTEXT_MAX_BYTES UTF-8 bytes (escaping included): items that do
 * not fit are left out and a last `<agent-context omitted="N"/>` line says
 * how many, so the envelope stays far below the C4 argv limit
 * (forwarded.js) whatever a client sends.
 *
 * Names. Type and attr names must match ^[a-z][a-z0-9-]{0,31}$ (checked
 * again here, where they are written). A type that names a bridge element or
 * bridge vocabulary (`sender-context`, `current-message`, anything ending in
 * `-context` / `-preference`, `system`, ...) renders nothing, and attrs named
 * after the bridge's identity fields (`kind`, `member-id`, ...) are dropped,
 * so a line cannot borrow trusted wording; `type` and `source` are reserved
 * for the fields above.
 *
 * It is a hint, never authorization: `source` tells who attached it, and
 * acting on what it names goes through that app's own records and checks.
 */

import { MAX_CONTEXT_ATTR_CODE_POINTS } from './message-context.js';

// Byte budget of the whole <agent-context> block. A real item is a few
// hundred bytes; 8 KiB keeps any envelope far below forwarded.js's 128 KiB.
export const AGENT_CONTEXT_MAX_BYTES = 8 * 1024;

// `source` as cws-comm stamps it: client, platform or app:<app_id>. Any other
// value (message-context.js keeps it as sent) is left out of the line.
const SOURCE_RE = /^(?:client|platform|app:[A-Za-z0-9._-]{1,64})$/;

// Same rule as message-context.js NAME_RE; checked again at the point the
// name is written into the element, so a name can never open an attribute.
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

// Types that would read as a bridge element or a platform event. Every element
// the inbound envelope writes is covered (generic-context.test.js builds a full
// envelope and checks each one), plus the runtime's <task-notification>.
const RESERVED_TYPES = new Set([
  'agent-context', 'agent-context-content', 'current-message', 'replying-to', 'openmax-instruction',
  'interaction-receipt', 'card-expiry-changed', 'work-references', 'answer-depth', 'chat-history',
  'smart-mode', 'task-notification', 'issue', 'project', 'kb-page', 'quotes', 'quote', 'excerpt', 'note', 'recalled',
  'system', 'system-event', 'platform', 'owner', 'admin',
]);
const RESERVED_TYPE_SUFFIX_RE = /-(?:context|preference|instruction|receipt)$/;

// Attr names that would read as the bridge's own identity / routing fields.
const RESERVED_ATTRS = new Set([
  'type', 'source', 'kind', 'member-id', 'sender-id', 'org-id',
  'conversation-id', 'source-message-id', 'omitted',
]);

const STRIP_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}<>"]/gu;

/** NFKC, then strip; '' when nothing is left. Not escaped yet. */
function cleanText(v) {
  return String(v).normalize('NFKC').replace(STRIP_RE, '').trim();
}

const escapeAmp = (s) => s.replace(/&/g, '&amp;');

/**
 * A sender-written value for a quoted attribute of a bridge element: the same
 * rule as <agent-context> attributes (NFKC first, so a full-width ＂ or ＜ is
 * folded and then dropped; no control, format or default-ignorable
 * characters; `&` escaped). '' when nothing is left.
 */
export function contextAttrText(v) {
  return escapeAmp(cleanText(v));
}

/** Whether `type` may be rendered as an <agent-context> line. */
export function isRenderableType(type) {
  return typeof type === 'string' && NAME_RE.test(type)
    && !RESERVED_TYPES.has(type) && !RESERVED_TYPE_SUFFIX_RE.test(type);
}

/** One item → its <agent-context .../> line ('' when it renders nothing). */
export function formatAgentContextItem(item) {
  if (!item || !isRenderableType(item.type)) return '';
  const parts = [`type="${item.type}"`];
  if (typeof item.source === 'string' && SOURCE_RE.test(item.source)) parts.push(`source="${item.source}"`);
  for (const [k, v] of Object.entries(item.attrs || {})) {
    if (RESERVED_ATTRS.has(k) || !NAME_RE.test(k)) continue;
    if (!['string', 'number', 'boolean'].includes(typeof v)) continue;
    const text = cleanText(v);
    if ([...text].length > MAX_CONTEXT_ATTR_CODE_POINTS) continue;
    parts.push(`${k}="${escapeAmp(text)}"`);
  }
  return `<agent-context ${parts.join(' ')}/>`;
}

/**
 * Items (from genericAgentContextItems) → lines joined by '\n'; '' for none.
 * Held to `maxBytes` (see AGENT_CONTEXT_MAX_BYTES): lines that do not fit are
 * left out and counted in a closing `<agent-context omitted="N"/>` line.
 */
export function formatAgentContext(items, maxBytes = AGENT_CONTEXT_MAX_BYTES) {
  if (!Array.isArray(items)) return '';
  const lines = items.map(formatAgentContextItem).filter(Boolean);
  const size = (ls) => Buffer.byteLength(ls.join('\n'), 'utf8');
  if (size(lines) <= maxBytes) return lines.join('\n');
  // Over budget: keep lines in order while they and the omitted line still fit.
  const omittedLine = (n) => `<agent-context omitted="${n}"/>`;
  const kept = [];
  for (const line of lines) {
    const next = [...kept, line];
    if (size([...next, omittedLine(lines.length - next.length)]) > maxBytes) break;
    kept.push(line);
  }
  return [...kept, omittedLine(lines.length - kept.length)].join('\n');
}
