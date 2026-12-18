/**
 * Lossless JSON for large integer IDs.
 *
 * JSON.parse turns every number into an IEEE-754 double, so an integer above
 * Number.MAX_SAFE_INTEGER (2^53 - 1) is silently rounded: Shopee's
 * batch_add_item task_id 202612170000131371 became 202612170000131360, and
 * looking that value up returned ANOTHER shop's task (INT, 2026-12-17). The
 * same rounding hit request params: conn.invoke JSON.parses its CLI argument,
 * so the integer was already wrong before the request was sent.
 *
 * parseJsonLossless keeps every integer literal outside the safe range as its
 * exact decimal digits, as a STRING. Everything else (safe integers, decimals,
 * exponents, strings, structure) parses exactly as JSON.parse does. Only
 * integer literals (optional "-", digits, no fraction or exponent) are touched.
 * A decimal or exponent number stays a (possibly rounded) number, as before.
 *
 * Outbound, rawifyUnsafeIntegers turns such digit strings back into raw JSON
 * numbers (JSON.rawJSON, Node >= 21) wherever the action's input_schema
 * declares an integer / number, so a provider that wants a JSON number gets
 * the exact digits. Without JSON.rawJSON (Node 20) the value stays a string.
 */

const INTEGER_LITERAL_RE = /^-?(?:0|[1-9]\d*)$/;

/** Whether `s` is an integer literal whose value is outside the safe integer range. */
export function isUnsafeIntegerLiteral(s) {
  return typeof s === 'string' && INTEGER_LITERAL_RE.test(s) && !Number.isSafeInteger(Number(s));
}

/**
 * Quote every unsafe integer literal of a JSON text (outside string literals)
 * so JSON.parse yields its exact digits as a string. Returns the text
 * unchanged when it has none (the common case).
 */
export function quoteUnsafeIntegers(text) {
  if (typeof text !== 'string' || !/\d{16}/.test(text)) return text; // < 16 digits is always safe
  let out = '';
  let last = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x22) { // '"' - skip the whole string literal
      i++;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (d === 0x5c) { i += 2; continue; } // backslash escape
        i++;
        if (d === 0x22) break;
      }
      continue;
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) { // '-' or digit: a number token
      let j = i + 1;
      while (j < n) {
        const d = text.charCodeAt(j);
        if ((d >= 0x30 && d <= 0x39) || d === 0x2e || d === 0x65 || d === 0x45 || d === 0x2b || d === 0x2d) j++;
        else break;
      }
      const token = text.slice(i, j);
      if (isUnsafeIntegerLiteral(token)) {
        out += text.slice(last, i) + '"' + token + '"';
        last = j;
      }
      i = j;
      continue;
    }
    i++;
  }
  return last === 0 ? text : out + text.slice(last);
}

/** JSON.parse that keeps integers outside the safe range as exact digit strings. Throws like JSON.parse. */
export function parseJsonLossless(text) {
  return JSON.parse(quoteUnsafeIntegers(text));
}

const HAS_RAW_JSON = typeof JSON.rawJSON === 'function';

/** Whether `value` (any depth) holds an unsafe-integer digit string. */
export function containsUnsafeInteger(value) {
  if (typeof value === 'string') return isUnsafeIntegerLiteral(value);
  if (Array.isArray(value)) return value.some(containsUnsafeInteger);
  if (value && typeof value === 'object') return Object.values(value).some(containsUnsafeInteger);
  return false;
}

function schemaTypes(schema) {
  if (!schema || typeof schema !== 'object') return [];
  return Array.isArray(schema.type) ? schema.type : [schema.type];
}

/**
 * Copy `value`, replacing unsafe-integer digit strings with raw JSON numbers
 * wherever `schema` (a JSON Schema node) declares integer / number. Follows
 * `properties` and `items`. Returns `value` itself when nothing changes, so a
 * body without such values serializes byte-identically.
 */
export function rawifyUnsafeIntegers(value, schema) {
  if (!HAS_RAW_JSON || !schema || typeof schema !== 'object') return value;
  if (typeof value === 'string') {
    const t = schemaTypes(schema);
    return (t.includes('integer') || t.includes('number')) && isUnsafeIntegerLiteral(value) ? JSON.rawJSON(value) : value;
  }
  if (Array.isArray(value)) {
    if (!schema.items || typeof schema.items !== 'object') return value;
    let changed = false;
    const out = value.map((v) => {
      const r = rawifyUnsafeIntegers(v, schema.items);
      if (r !== v) changed = true;
      return r;
    });
    return changed ? out : value;
  }
  if (value && typeof value === 'object') {
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
    if (!props) return value;
    let changed = false;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const r = props[k] ? rawifyUnsafeIntegers(v, props[k]) : v;
      if (r !== v) changed = true;
      out[k] = r;
    }
    return changed ? out : value;
  }
  return value;
}
