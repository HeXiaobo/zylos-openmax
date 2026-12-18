/**
 * Shared secret-redaction helper for RPC/debug logging.
 *
 * token.js and client.js both log request/response bodies for debugging
 * (gated by COCO_RPC_LOG). Those bodies carry access_token/refresh_token
 * values on the auth endpoints — this strips sensitive field values, judged
 * by the field NAME (exact names, name-shape rules, name/value pairs), at any
 * nesting depth, before anything is serialized to a log line.
 *
 * Limits — it never scans VALUES. Not redacted: a password inside a string
 * under a non-secret name (a DSN in `args` / `url`, a `K=V` string), names
 * the rules do not know (`DB_PASS`, a bare `*_KEY`, `EncodingAESKey`), and
 * name/value pairs spelled `Name` / `Value`. So any route whose body can carry
 * such values (connection Acquire, channel credential pull, conn.shops,
 * computer-remote, task inventory) must pass `sensitiveBody` to client.js so
 * the body is never logged at all, or hide the carrying fields with
 * `logRedactKeys` (request signing hides url / body / headers /
 * signed_params that way); this module is only the backstop for the other
 * routes.
 *
 * No dependencies (leaf module) so token.js can use it without creating the
 * circular import it explicitly avoids with client.js.
 */

// Exact names first; the name-shape rules below (isSensitiveKey) catch the
// connector-specific variants. A plain substring match on /token/ or /secret/
// is avoided: it would also catch access_token_expires_at /
// refresh_token_expires_at (plain timestamps, useful for debugging expiry).
const SENSITIVE_KEYS = new Set([
  'access_token', 'refresh_token', 'id_token', 'token',
  'upload_token', 'verify_token',
  'api_key', 'apikey',
  'client_secret', 'clientsecret', 'app_secret',
  'password', 'secret', 'ticket',
  'webhook_url',
  // Composio upload-slot responses: a presigned PUT URL is a bearer credential
  // for one storage object, so it never reaches an RPC log line.
  'presigned_url', 'new_presigned_url',
  // OpenMax Browser prepare-result: the browser-remote connection Key. Bare
  // `key` also names non-secret fields (card form field keys); those only lose
  // their value in RPC log lines, which is the safe side to err on.
  'key',
  // Request signatures: server-side request signing (/sign `signed_params`
  // carries `sign`) and connection-issued signatures such as Shopee's
  // url_placeholders sign_* (matched by prefix below) — bound to a token, so
  // handled like one.
  'sign', 'signature', 'signed_params',
]);

// Name-shape rules, for secrets whose exact field names vary by connector.
// A direct-mode / MCP Acquire answer carries user-chosen names (an MCP server's
// env `DB_PASSWORD`, a header `X-Api-Key`, a channel `bot_token`) that the
// exact-name set above cannot list. The key is normalized (camelCase and
// dashes → snake_case, lower-case) and then:
//   - `password` / `passwd` / `passphrase` anywhere in the name (also the
//     one-word env names `PGPASSWORD`, `MYSQL_PASSWORD`), or a `pwd` word →
//     redacted;
//   - a name ENDING in a secret noun (`…_token`, `…_secret`, `…_api_key`,
//     `…_private_key`, `authorization`, `cookie`, …) → redacted.
// Suffix-only on purpose for token/secret: `token_type`, `credential_mode`,
// `access_token_expires_at` (a timestamp, useful for expiry debugging) keep
// their values.
const PASSWORD_WORD = /password|passwd|passphrase|(^|_)pwd(_|$)/;
const SECRET_SUFFIX = /(^|_)(secret|token|apikey|api_key|access_key|secret_key|private_key|signing_key|encrypt_key|encryption_key|credential|credentials|authorization|cookie|dsn|connection_string)$/;

function normalizeKey(k) {
  return k.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
}

// Prefix rule, for signature families whose exact names vary (sign_*).
function isSensitiveKey(k) {
  const lower = k.toLowerCase();
  if (SENSITIVE_KEYS.has(lower) || lower.startsWith('sign_')) return true;
  const norm = normalizeKey(k);
  return SENSITIVE_KEYS.has(norm) || PASSWORD_WORD.test(norm) || SECRET_SUFFIX.test(norm);
}

// A name/value pair object ({ name: 'DB_PASSWORD', value: '…' } — k8s-style
// env lists, header arrays) carries its secret under `value`: judge the pair
// by its `name` / `key`.
const PAIR_VALUE_KEYS = ['value', 'val'];

export function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    const pairName = typeof value.name === 'string' ? value.name : (typeof value.key === 'string' ? value.key : null);
    const pairSecret = pairName !== null && isSensitiveKey(pairName);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitiveKey(k) || (pairSecret && PAIR_VALUE_KEYS.includes(k)) ? '[REDACTED]' : redactSecrets(v);
    }
    return out;
  }
  return value;
}
