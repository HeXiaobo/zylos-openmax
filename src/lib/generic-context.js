/**
 * Generic message context (#1207 / D-597): every `metadata.context` item
 * addressed to the Agent (audience=agent) that has no dedicated reader
 * (message-context.js DEDICATED_TYPES) is rendered as one line
 *
 *   <agent-context type="page" source="client" app="workflows" page="detail" .../>
 *
 * above <current-message>, never inside it, so text typed by a user cannot
 * produce it. An app that attaches a new type reaches the Agent without a
 * plugin change.
 *
 * What is rendered: `type`, `source` (as cws-comm stamped it; absent when the
 * message has none) and the scalar `attrs`. `data` is never rendered: large
 * content is looked up by id, and leaving it out keeps the injection surface
 * small. Limits are the ones message-context.js already applies: at most
 * MAX_CONTEXT_ITEMS items, MAX_CONTEXT_ATTRS attrs per item, string values up
 * to MAX_CONTEXT_ATTR_CODE_POINTS (an over-long value is dropped whole, not
 * cut); type and attr names match ^[a-z][a-z0-9-]{0,31}$.
 *
 * Values (type and source too) are NFKC-normalized first, so full-width
 * look-alikes such as ＂ and ＝ become their ASCII forms and are handled
 * below; then every control (Cc: tab, \v, \f, ESC, NEL, ...), format (Cf:
 * bidi overrides such as U+202E, zero-width characters, the U+E0000 tag
 * block) and line / paragraph separator (Zl, Zp) character is removed, with
 * angle brackets and double quotes, and `&` is escaped. A value can then
 * neither close the element, start a new line or element, nor carry text
 * the model reads but a person cannot see. Names are checked again here
 * (^[a-z][a-z0-9-]{0,31}$, the same rule message-context.js applies
 * upstream): an item whose type fails renders nothing, an attr whose name
 * fails is dropped. An attr named `type` or `source` is skipped: those two
 * names are reserved for the fields above.
 *
 * It is a hint, never authorization: `source` tells who attached it, and
 * acting on what it names goes through that app's own records and checks.
 */

const RESERVED = new Set(['type', 'source']);
// `source` as cws-comm stamps it: client, platform or app:<app_id>. Any other
// value (message-context.js keeps it as sent) is left out of the line.
const SOURCE_RE = /^(?:client|platform|app:[A-Za-z0-9._-]{1,64})$/;

// Same rule as message-context.js NAME_RE; checked again at the point the
// name is written into the element, so a name can never open an attribute.
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

function cleanValue(v) {
  return String(v)
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>"]/gu, '')
    .replace(/&/g, '&amp;')
    .trim();
}

/** One item → its <agent-context .../> line ('' when it has no type). */
export function formatAgentContextItem(item) {
  if (!item || typeof item.type !== 'string' || !NAME_RE.test(item.type)) return '';
  const parts = [`type="${cleanValue(item.type)}"`];
  if (typeof item.source === 'string' && SOURCE_RE.test(item.source)) parts.push(`source="${cleanValue(item.source)}"`);
  for (const [k, v] of Object.entries(item.attrs || {})) {
    if (RESERVED.has(k) || !NAME_RE.test(k)) continue;
    if (!['string', 'number', 'boolean'].includes(typeof v)) continue;
    parts.push(`${k}="${cleanValue(v)}"`);
  }
  return `<agent-context ${parts.join(' ')}/>`;
}

/** Items (from genericAgentContextItems) → lines joined by '\n'; '' for none. */
export function formatAgentContext(items) {
  if (!Array.isArray(items)) return '';
  return items.map(formatAgentContextItem).filter(Boolean).join('\n');
}
